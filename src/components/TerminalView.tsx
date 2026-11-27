import { useEffect, useRef } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { Pty } from "unkernel/web";
import type { SandboxKernel } from "../sandbox/kernelManager";
import type { TerminalPalette } from "../theme/themes";
import type { KernelStatus } from "../types";

interface TerminalViewProps {
  sandbox: SandboxKernel;
  kernelStatus: KernelStatus;
  bootNonce: number;
  visible: boolean;
  palette: TerminalPalette;
  onExposeSend?: (sendFn: (cmd: string) => void) => void;
  /** Called each time a shell is attached and can take input. */
  onReady?: () => void;
}

export function TerminalView({
  sandbox,
  kernelStatus,
  bootNonce,
  visible,
  palette,
  onExposeSend,
  onReady,
}: TerminalViewProps) {
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const ptyRef = useRef<Pty | null>(null);

  useEffect(() => {
    onExposeSend?.((cmd: string) => {
      ptyRef.current?.write(cmd).catch(() => {});
      termRef.current?.focus();
    });
  }, [onExposeSend]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12.5,
      lineHeight: 1.4,
      fontFamily: '"Geist Mono", "JetBrains Mono", "SF Mono", Menlo, Monaco, monospace',
      theme: palette,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    fit.fit();

    termRef.current = term;
    fitRef.current = fit;

    const dataSub = term.onData((data) => {
      ptyRef.current?.write(data).catch(() => {});
    });

    const ro = new ResizeObserver(() => {
      try {
        fit.fit();
        if (ptyRef.current && term.cols > 0 && term.rows > 0) {
          ptyRef.current.resize(term.cols, term.rows);
        }
      } catch {
        // ignore resize while hidden
      }
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      dataSub.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Live-update terminal theme when user switches T3 Code theme
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = palette;
    }
  }, [palette]);

  useEffect(() => {
    if (!visible) return;
    const id = requestAnimationFrame(() => {
      try {
        fitRef.current?.fit();
        const t = termRef.current;
        if (ptyRef.current && t && t.cols > 0 && t.rows > 0) {
          ptyRef.current.resize(t.cols, t.rows);
        }
      } catch {
        // ignore
      }
    });
    return () => cancelAnimationFrame(id);
  }, [visible]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;

    if (kernelStatus === "booting") {
      term.reset();
      term.writeln("\x1b[90mBooting Linux 7.3 kernel on WebAssembly (Alpine 3.24)...\x1b[0m");
      return;
    }

    if (kernelStatus !== "ready") return;

    let cancelled = false;
    let activePty: Pty | null = null;

    (async () => {
      try {
        const cols = Math.max(40, term.cols || 80);
        const rows = Math.max(12, term.rows || 24);
        const pty = await sandbox.spawnShell(cols, rows);
        if (cancelled) {
          await pty.close().catch(() => {});
          return;
        }
        activePty = pty;
        ptyRef.current = pty;

        term.reset();
        const clis = sandbox.getTelemetry().agentClis;
        const ready = [clis.claude ? "claude" : null, clis.codex ? "codex" : null].filter(Boolean);
        const cliNote =
          ready.length > 0
            ? `${ready.join(" & ")} ready`
            : "install claude / codex in Settings → Providers";
        term.writeln(
          `\x1b[90m● Alpine Linux 3.24 (aarch64 · wasm) · /workspace · ${cliNote}\x1b[0m\r\n`
        );
        onReadyRef.current?.();

        const reader = pty.output.getReader();
        while (!cancelled) {
          const { done, value } = await reader.read();
          if (done) break;
          term.write(value);
        }
      } catch (err) {
        if (!cancelled) {
          term.writeln(
            `\r\n\x1b[31m[terminal error] ${err instanceof Error ? err.message : String(err)}\x1b[0m`
          );
        }
      }
    })();

    return () => {
      cancelled = true;
      if (ptyRef.current === activePty) {
        ptyRef.current = null;
      }
      if (activePty) {
        activePty.close().catch(() => {});
      }
    };
  }, [sandbox, kernelStatus, bootNonce]);

  return (
    <div
      ref={containerRef}
      className="terminal-host"
      style={{ background: palette.background }}
    />
  );
}
