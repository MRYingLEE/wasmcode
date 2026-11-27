import type { ExecResult, KernelHandle, Subprocess } from "unkernel/web";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });
const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;

export class ExecTimeoutError extends Error {
  public readonly timeoutMs: number;
  public readonly stdout: string;
  public readonly stderr: string;

  constructor(timeoutMs: number, stdout: string, stderr: string) {
    super(`Command timed out and was killed after ${timeoutMs}ms`);
    this.name = "ExecTimeoutError";
    this.timeoutMs = timeoutMs;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

export interface ExecWithDeadlineOptions {
  cwd?: string;
  env?: Record<string, string>;
  user?: string;
  /** Bytes for stdin, then EOF. A stream is piped with backpressure and cancelled if the process ends first. */
  input?: Uint8Array | string | ReadableStream<Uint8Array>;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxBuffer?: number;
  encoding?: "utf8" | "buffer";
}

function concatChunks(chunks: Uint8Array[], totalLen: number): Uint8Array {
  const out = new Uint8Array(totalLen);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

export async function execWithDeadline(
  vm: KernelHandle,
  file: string,
  args: readonly string[],
  opts: ExecWithDeadlineOptions & { encoding: "buffer" }
): Promise<ExecResult<Uint8Array>>;
export async function execWithDeadline(
  vm: KernelHandle,
  file: string,
  args?: readonly string[],
  opts?: ExecWithDeadlineOptions & { encoding?: "utf8" }
): Promise<ExecResult<string>>;
export async function execWithDeadline(
  vm: KernelHandle,
  file: string,
  args: readonly string[] = [],
  opts: ExecWithDeadlineOptions = {}
): Promise<ExecResult<string> | ExecResult<Uint8Array>> {
  const timeoutMs = opts.timeoutMs ?? 30000;
  const maxBuffer = opts.maxBuffer ?? DEFAULT_MAX_BUFFER;
  const encoding = opts.encoding ?? "utf8";
  const callerSignal = opts.signal;

  if (callerSignal?.aborted) {
    throw new DOMException("Command aborted", "AbortError");
  }

  // Combine caller signal + real run-duration deadline controller
  const combinedAc = new AbortController();
  let timedOut = false;
  let callerAborted = false;
  let overflowErr: Error | null = null;

  const onCallerAbort = () => {
    callerAborted = true;
    combinedAc.abort();
  };
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  const armTimer = (onTimeout: () => void) => {
    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      deadlineTimer = globalThis.setTimeout(() => {
        timedOut = true;
        onTimeout();
      }, timeoutMs);
    }
  };
  const clearTimer = () => {
    if (deadlineTimer !== null) {
      globalThis.clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
  };

  let p: Subprocess;
  let killProc = () => {
    combinedAc.abort();
  };
  armTimer(() => killProc());

  try {
    p = await vm.spawn(file, args, {
      pty: false,
      cwd: opts.cwd,
      env: opts.env,
      user: opts.user,
      timeout: Math.min(Math.max(timeoutMs, 1000), 30000),
      signal: combinedAc.signal,
    });
  } catch (err) {
    clearTimer();
    callerSignal?.removeEventListener("abort", onCallerAbort);
    if (timedOut) {
      throw new ExecTimeoutError(timeoutMs, "", "");
    }
    throw err;
  }

  let killed = false;
  const sendKill = () => {
    if (killed) return;
    killed = true;
    try {
      p.kill("KILL");
    } catch {
      // session may already be closing
    }
  };
  killProc = sendKill;

  if (timedOut || callerAborted || callerSignal?.aborted) {
    sendKill();
  }
  const onAbortRunning = () => {
    callerAborted = true;
    sendKill();
  };
  callerSignal?.addEventListener("abort", onAbortRunning, { once: true });

  const stdoutChunks: Uint8Array[] = [];
  let stdoutLen = 0;
  const stderrChunks: Uint8Array[] = [];
  let stderrLen = 0;

  const readStream = async (
    stream: ReadableStream<Uint8Array>,
    target: Uint8Array[],
    getLen: () => number,
    setLen: (n: number) => void,
    streamName: string
  ) => {
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const nextLen = getLen() + value.byteLength;
        if (nextLen > maxBuffer) {
          if (!overflowErr) {
            overflowErr = new Error(`${streamName} exceeded maxBuffer (${maxBuffer} bytes)`);
          }
          sendKill();
          continue;
        }
        target.push(value);
        setLen(nextLen);
      }
    } catch {
      // stream may close abruptly when process is SIGKILLed
    } finally {
      reader.releaseLock();
    }
  };

  const inputAc = new AbortController();
  const feedInput = async () => {
    if (opts.input instanceof ReadableStream) {
      try {
        await opts.input.pipeTo(p.stdin as WritableStream<Uint8Array>, { signal: inputAc.signal });
      } catch {
        // the process ended, was killed, or the source failed; the exit status reports it
      }
      return;
    }
    const writer = p.stdin.getWriter();
    try {
      if (opts.input !== undefined) {
        const bytes = typeof opts.input === "string" ? textEncoder.encode(opts.input) : opts.input;
        if (bytes.byteLength > 0) {
          await writer.write(bytes).catch(() => {});
        }
      }
      await writer.close().catch(() => {});
    } finally {
      writer.releaseLock();
    }
  };

  try {
    const endedPromise = p.ended;
    const streamsDone = Promise.all([
      readStream(
        p.stdout,
        stdoutChunks,
        () => stdoutLen,
        (n) => {
          stdoutLen = n;
        },
        "stdout"
      ),
      readStream(
        p.stderr,
        stderrChunks,
        () => stderrLen,
        (n) => {
          stderrLen = n;
        },
        "stderr"
      ),
      feedInput(),
    ]);

    const end = await endedPromise;
    await Promise.race([
      streamsDone,
      new Promise<void>((r) => globalThis.setTimeout(r, 500)),
    ]);

    const rawOut = concatChunks(stdoutChunks, stdoutLen);
    const rawErr = concatChunks(stderrChunks, stderrLen);

    if (timedOut) {
      throw new ExecTimeoutError(
        timeoutMs,
        textDecoder.decode(rawOut),
        textDecoder.decode(rawErr)
      );
    }
    if (callerAborted) {
      throw new DOMException("Command aborted", "AbortError");
    }
    if (overflowErr) {
      throw overflowErr;
    }

    if (end.type === "exit" || end.type === "signal") {
      if (encoding === "buffer") {
        return {
          stdout: rawOut,
          stderr: rawErr,
          exitCode: end.type === "exit" ? end.code : null,
          signal: end.type === "signal" ? end.signal : null,
        };
      }
      return {
        stdout: textDecoder.decode(rawOut),
        stderr: textDecoder.decode(rawErr),
        exitCode: end.type === "exit" ? end.code : null,
        signal: end.type === "signal" ? end.signal : null,
      };
    }

    throw new Error("Guest session closed before process exited.");
  } finally {
    clearTimer();
    inputAc.abort();
    callerSignal?.removeEventListener("abort", onCallerAbort);
    callerSignal?.removeEventListener("abort", onAbortRunning);
    await p.close().catch(() => {});
  }
}
