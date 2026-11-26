import { useState } from "react";
import { Check, Copy, Play, Sparkles } from "lucide-react";

function renderInline(text: string) {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return <code key={idx}>{part.slice(1, -1)}</code>;
    }
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return <strong key={idx}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2 && !part.startsWith("**")) {
      return <em key={idx}>{part.slice(1, -1)}</em>;
    }
    return <span key={idx}>{part}</span>;
  });
}

function CodeBlock({
  lang,
  code,
  onRunInTerminal,
  onRenderHtml,
}: {
  lang: string;
  code: string;
  onRunInTerminal?: (cmd: string) => void;
  onRenderHtml?: (html: string, title: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const normLang = lang.toLowerCase();
  const isShell = normLang === "bash" || normLang === "sh" || normLang === "shell" || normLang === "zsh";
  const isRenderable =
    normLang === "html" ||
    normLang === "svg" ||
    code.trimStart().startsWith("<!doctype html") ||
    code.trimStart().startsWith("<svg");

  const handleCopy = async () => {
    await navigator.clipboard.writeText(code).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="md-code-wrap">
      <div className="md-code-bar">
        <span>{lang || "code"}</span>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          {isShell && onRunInTerminal && (
            <button
              className="btn btn-ghost btn-xs"
              style={{ padding: "1px 6px" }}
              onClick={() => onRunInTerminal(code.endsWith("\n") ? code : `${code}\n`)}
              title="Run this snippet inside Wasm Linux Terminal"
            >
              <Play size={10} />
              <span>Run</span>
            </button>
          )}
          {isRenderable && onRenderHtml && (
            <button
              className="btn btn-ghost btn-xs"
              style={{ padding: "1px 6px" }}
              onClick={() => onRenderHtml(code, normLang === "svg" ? "Inline SVG" : "Inline HTML")}
              title="Render live in Canvas pane"
            >
              <Sparkles size={10} />
              <span>Render</span>
            </button>
          )}
          <button
            className="btn btn-ghost btn-xs"
            style={{ padding: "1px 6px" }}
            onClick={() => void handleCopy()}
          >
            {copied ? <Check size={11} color="var(--green)" /> : <Copy size={11} />}
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
        </div>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function MarkdownRenderer({
  text,
  onRunInTerminal,
  onRenderHtml,
}: {
  text: string;
  onRunInTerminal?: (cmd: string) => void;
  onRenderHtml?: (html: string, title: string) => void;
}) {
  const segments = text.split(/(```[\s\S]*?```)/g);

  return (
    <div className="md-body">
      {segments.map((seg, segIdx) => {
        if (seg.startsWith("```") && seg.endsWith("```")) {
          const inner = seg.slice(3, -3);
          const nl = inner.indexOf("\n");
          const lang = nl !== -1 ? inner.slice(0, nl).trim() : "";
          const code = nl !== -1 ? inner.slice(nl + 1).replace(/\n$/, "") : inner;
          return (
            <CodeBlock
              key={segIdx}
              lang={lang}
              code={code}
              onRunInTerminal={onRunInTerminal}
              onRenderHtml={onRenderHtml}
            />
          );
        }

        const lines = seg.split("\n");
        const nodes: React.ReactNode[] = [];
        let listItems: string[] = [];
        let listOrdered = false;
        let paraLines: string[] = [];

        const flushPara = (key: string) => {
          if (paraLines.length === 0) return;
          const joined = paraLines.join("\n").trim();
          paraLines = [];
          if (!joined) return;
          nodes.push(
            <p key={key} style={{ whiteSpace: "pre-wrap" }}>
              {renderInline(joined)}
            </p>
          );
        };

        const flushList = (key: string) => {
          if (listItems.length === 0) return;
          const items = listItems;
          listItems = [];
          const Tag = listOrdered ? "ol" : "ul";
          nodes.push(
            <Tag key={key}>
              {items.map((item, idx) => (
                <li key={idx}>{renderInline(item)}</li>
              ))}
            </Tag>
          );
        };

        lines.forEach((line, i) => {
          const trimmed = line.trim();
          if (!trimmed) {
            flushPara(`p_${segIdx}_${i}`);
            flushList(`l_${segIdx}_${i}`);
            return;
          }

          if (trimmed.startsWith("### ")) {
            flushPara(`p_${segIdx}_${i}`);
            flushList(`l_${segIdx}_${i}`);
            nodes.push(<h3 key={`h3_${segIdx}_${i}`}>{renderInline(trimmed.slice(4))}</h3>);
            return;
          }
          if (trimmed.startsWith("## ")) {
            flushPara(`p_${segIdx}_${i}`);
            flushList(`l_${segIdx}_${i}`);
            nodes.push(<h2 key={`h2_${segIdx}_${i}`}>{renderInline(trimmed.slice(3))}</h2>);
            return;
          }
          if (trimmed.startsWith("# ")) {
            flushPara(`p_${segIdx}_${i}`);
            flushList(`l_${segIdx}_${i}`);
            nodes.push(<h1 key={`h1_${segIdx}_${i}`}>{renderInline(trimmed.slice(2))}</h1>);
            return;
          }

          const ulMatch = /^[-*•]\s+(.*)$/.exec(trimmed);
          if (ulMatch) {
            flushPara(`p_${segIdx}_${i}`);
            if (listItems.length > 0 && listOrdered) flushList(`l_${segIdx}_${i}`);
            listOrdered = false;
            listItems.push(ulMatch[1]);
            return;
          }

          const olMatch = /^\d+\.\s+(.*)$/.exec(trimmed);
          if (olMatch) {
            flushPara(`p_${segIdx}_${i}`);
            if (listItems.length > 0 && !listOrdered) flushList(`l_${segIdx}_${i}`);
            listOrdered = true;
            listItems.push(olMatch[1]);
            return;
          }

          flushList(`l_${segIdx}_${i}`);
          paraLines.push(line);
        });

        flushPara(`p_end_${segIdx}`);
        flushList(`l_end_${segIdx}`);
        return <div key={segIdx}>{nodes}</div>;
      })}
    </div>
  );
}
