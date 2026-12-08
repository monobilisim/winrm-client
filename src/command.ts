import { XMLBuilder } from 'fast-xml-parser';
import { getSoapHeaderRequest } from './base-request';
import { sendHttp } from './utils/http';
import type {
  CommandParams,
  CommandResponse,
  ReceiveResponse,
  SendInputParams,
  SendInputResponse,
  ReceiveOutputResult,
  StreamData,
} from './types';
import { createLogger } from './utils/logger';
import {
  extractCommandId,
  extractStreams,
  isCommandDone,
  extractSendResult,
} from './utils/xml-parser';

const logger = createLogger('command');

function buildRunCommandRequest(params: CommandParams): string {
  const res = getSoapHeaderRequest({
    action: 'http://schemas.microsoft.com/wbem/wsman/1/windows/shell/Command',
    shellId: params.shellId,
  });

  // WINRS_CONSOLEMODE_STDIN: TRUE = enable stdin for interactive commands
  // WINRS_SKIP_CMD_SHELL: FALSE = run through cmd.exe (needed for shell features like pipes)
  res['s:Header']['wsman:OptionSet'] = [];
  res['s:Header']['wsman:OptionSet'].push({
    'wsman:Option': [
      {
        '@Name': 'WINRS_CONSOLEMODE_STDIN',
        '#': 'TRUE',
      },
      {
        '@Name': 'WINRS_SKIP_CMD_SHELL',
        '#': 'FALSE',
      },
    ],
  });
  res['s:Body'] = {
    'rsp:CommandLine': {
      'rsp:Command': params.command,
    },
  };

  const builder = new XMLBuilder({
    attributeNamePrefix: '@',
    textNodeName: '#',
    ignoreAttributes: false,
    format: true,
    suppressBooleanAttributes: false,
  });
  return builder.build({ 's:Envelope': res });
}

function buildReceiveOutputRequest(params: CommandParams): string {
  const res = getSoapHeaderRequest({
    action: 'http://schemas.microsoft.com/wbem/wsman/1/windows/shell/Receive',
    shellId: params.shellId,
  });

  res['s:Body'] = {
    'rsp:Receive': {
      'rsp:DesiredStream': {
        '@CommandId': params.commandId!,
        '#': 'stdout stderr',
      },
    },
  };

  const builder = new XMLBuilder({
    attributeNamePrefix: '@',
    textNodeName: '#',
    ignoreAttributes: false,
    format: true,
    suppressBooleanAttributes: false,
  });
  return builder.build({ 's:Envelope': res });
}

function buildSendInputRequest(params: SendInputParams): string {
  const res = getSoapHeaderRequest({
    action: 'http://schemas.microsoft.com/wbem/wsman/1/windows/shell/Send',
    shellId: params.shellId,
  });

  const base64Input = Buffer.from(params.input, 'utf8').toString('base64');

  res['s:Body'] = {
    'rsp:Send': {
      'rsp:Stream': {
        '@CommandId': params.commandId!,
        '@Name': 'stdin',
        '#': base64Input,
      },
    },
  };

  const builder = new XMLBuilder({
    attributeNamePrefix: '@',
    textNodeName: '#',
    ignoreAttributes: false,
    format: true,
    suppressBooleanAttributes: false,
  });
  return builder.build({ 's:Envelope': res });
}

export async function doExecuteCommand(params: CommandParams): Promise<string> {
  const req = buildRunCommandRequest(params);

  const result: CommandResponse = await sendHttp(
    req,
    params.host,
    params.port,
    params.path,
    params.username,
    params.password,
    params.authMethod,
    params.httpTimeout,
    params.useHttps,
    params.rejectUnauthorized
  );

  return extractCommandId(result);
}

export async function doSendInput(params: SendInputParams): Promise<void> {
  const req = buildSendInputRequest(params);

  const result: SendInputResponse = await sendHttp(
    req,
    params.host,
    params.port,
    params.path,
    params.username,
    params.password,
    params.authMethod,
    params.httpTimeout,
    params.useHttps,
    params.rejectUnauthorized
  );

  extractSendResult(result);
}

function generatePowershellCommand(
  params: CommandParams,
  interactive = false
): string {
  if (interactive) {
    // Interactive commands still need a literal command line so the
    // remote shell can prompt/respond on stdin.
    const args = [
      'powershell.exe',
      '-NoProfile',
      '-NoLogo',
      '-ExecutionPolicy',
      'Bypass',
      '-InputFormat',
      'Text',
      '-Command',
      '"& {',
      params.command,
      '}"',
    ];
    return args.join(' ');
  }

  // -EncodedCommand (base64 UTF-16LE) avoids cmd.exe/PowerShell quote-escaping
  // hazards entirely. The naive `-Command "& { ... }"` wrapping above breaks
  // as soon as the script body contains a double quote (e.g. Write-Output
  // "...", -Filter "...", any string literal), which cmd.exe treats as
  // closing the outer quote and truncates/corrupts the script.
  const encoded = Buffer.from(params.command ?? '', 'utf16le').toString(
    'base64'
  );
  return `powershell.exe -NoProfile -NonInteractive -NoLogo -ExecutionPolicy Bypass -EncodedCommand ${encoded}`;
}

export async function doExecutePowershell(
  params: CommandParams,
  interactive = false
): Promise<string> {
  params.command = generatePowershellCommand(params, interactive);
  return doExecuteCommand(params);
}

export async function doReceiveOutput(params: CommandParams): Promise<string> {
  let successOutput = '';
  let failedOutput = '';

  // WS-Man delivers output in chunks: keep issuing Receive until CommandState is Done.
  // Returning after the first response loses everything that arrives later — e.g. PowerShell
  // emits an early progress record on stderr ("#< CLIXML") and the real stdout comes after it.
  for (;;) {
    const req = buildReceiveOutputRequest(params);
    let result: ReceiveResponse;
    try {
      result = await sendHttp(
        req,
        params.host,
        params.port,
        params.path,
        params.username,
        params.password,
        params.authMethod,
        params.httpTimeout,
        params.useHttps,
        params.rejectUnauthorized
      );
    } catch (err) {
      // No output within OperationTimeout: the command is still running, receive again.
      if (/TimedOut|2150858793/.test(String(err))) continue;
      throw err;
    }

    const streams = extractStreams(result);
    logger.debug('receive chunk', { streams: streams.length });

    for (const stream of streams) {
      if (stream.name === 'stdout' && !stream.end) {
        successOutput += Buffer.from(stream.content, 'base64').toString(
          'ascii'
        );
      }
      if (stream.name === 'stderr' && !stream.end) {
        failedOutput += Buffer.from(stream.content, 'base64').toString('ascii');
      }
    }

    if (isCommandDone(result)) break;
  }

  logger.debug('outputs', { successOutput, failedOutput });

  if (successOutput) {
    return successOutput.trim();
  }
  return failedOutput.trim();
}

export async function doReceiveOutputNonBlocking(
  params: CommandParams
): Promise<ReceiveOutputResult> {
  const req = buildReceiveOutputRequest(params);

  logger.debug('doReceiveOutputNonBlocking', { req, params });

  const result: ReceiveResponse = await sendHttp(
    req,
    params.host,
    params.port,
    params.path,
    params.username,
    params.password,
    params.authMethod,
    params.httpTimeout,
    params.useHttps,
    params.rejectUnauthorized
  );

  const streams = extractStreams(result);

  let output = '';
  let stderr = '';
  let isComplete = isCommandDone(result);

  const streamData: StreamData[] = streams.map((stream) => ({
    name: stream.name,
    content: stream.content,
    end: stream.end,
  }));

  for (const stream of streams) {
    if (stream.name === 'stdout') {
      if (stream.end) {
        isComplete = true;
      } else if (stream.content) {
        output += Buffer.from(stream.content, 'base64').toString('ascii');
      }
    }
    if (stream.name === 'stderr') {
      if (stream.end) {
        isComplete = true;
      } else if (stream.content) {
        stderr += Buffer.from(stream.content, 'base64').toString('ascii');
      }
    }
  }

  return {
    output: output.trim(),
    stderr: stderr.trim(),
    isComplete,
    streams: streamData,
  };
}
