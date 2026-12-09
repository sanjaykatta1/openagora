// Pure-React Markdown renderer (zero dangerouslySetInnerHTML): keeps untrusted
// model output and tool snippets safe against HTML/script injection.
import { Fragment, useState, type ReactNode } from "react";
import { bridge } from "./api";

const SAFE_URL = /^(https:\/\/|http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$))/i;

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };
  return (
    <div className="md-codeblock">
      <div className="md-codehead">
        <span>{lang || "code"}</span>
        <button type="button" className="btn ghost md-copy" onClick={copy}>
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre><code>{code}</code></pre>
    </div>
  );
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let rest = text;
  let idx = 0;

  while (rest.length > 0) {
    // Match earliest inline construct: `code`, **bold**, *italic*, ~~strike~~, [label](url).
    const m = rest.match(/(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\s]+\)|\*[^*\n]+\*)/);
    if (!m || m.index === undefined) {
      nodes.push(rest);
      break;
    }
    if (m.index > 0) {
      nodes.push(rest.slice(0, m.index));
    }
    const token = m[0];
    const k = `${keyPrefix}-${idx++}`;
    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(<code key={k} className="md-inline-code">{token.slice(1, -1)}</code>);
    } else if (
      (token.startsWith("**") && token.endsWith("**"))
      || (token.startsWith("__") && token.endsWith("__"))
    ) {
      nodes.push(<strong key={k}>{renderInline(token.slice(2, -2), k)}</strong>);
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      nodes.push(<del key={k}>{renderInline(token.slice(2, -2), k)}</del>);
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(<em key={k}>{renderInline(token.slice(1, -1), k)}</em>);
    } else if (token.startsWith("[")) {
      const linkMatch = token.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
      if (linkMatch) {
        const [, label, href] = linkMatch;
        if (SAFE_URL.test(href)) {
          nodes.push(
            <a
              key={k}
              href={href}
              className="md-link"
              onClick={(e) => {
                e.preventDefault();
                void bridge?.openExternal(href);
              }}
            >
              {label}
            </a>,
          );
        } else {
          nodes.push(<Fragment key={k}>{label} ({href})</Fragment>);
        }
      } else {
        nodes.push(token);
      }
    } else {
      nodes.push(token);
    }
    rest = rest.slice(m.index + token.length);
  }
  return nodes;
}

export function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code blocks.
    const fence = line.match(/^```([\w.+-]*)\s*$/);
    if (fence) {
      const lang = fence[1] ?? "";
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(<CodeBlock key={`b-${blockKey++}`} lang={lang} code={codeLines.join("\n")} />);
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    if (/^---+\s*$/.test(line) || /^\*\*\*+\s*$/.test(line)) {
      blocks.push(<hr key={`b-${blockKey++}`} className="md-hr" />);
      i++;
      continue;
    }

    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      const content = renderInline(heading[2], `h-${blockKey}`);
      const key = `b-${blockKey++}`;
      if (level === 1) blocks.push(<h1 key={key} className="md-h">{content}</h1>);
      else if (level === 2) blocks.push(<h2 key={key} className="md-h">{content}</h2>);
      else if (level === 3) blocks.push(<h3 key={key} className="md-h">{content}</h3>);
      else blocks.push(<h4 key={key} className="md-h">{content}</h4>);
      i++;
      continue;
    }

    if (line.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].startsWith(">")) {
        quoteLines.push(lines[i].replace(/^>\s?/, ""));
        i++;
      }
      blocks.push(
        <blockquote key={`b-${blockKey++}`} className="md-quote">
          {renderInline(quoteLines.join(" "), `q-${blockKey}`)}
        </blockquote>,
      );
      continue;
    }

    if (/^\s*[-*•]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*•]\s+/, ""));
        i++;
      }
      const k = `ul-${blockKey++}`;
      blocks.push(
        <ul key={k} className="md-list">
          {items.map((item, j) => <li key={`${k}-${j}`}>{renderInline(item, `${k}-${j}`)}</li>)}
        </ul>,
      );
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i++;
      }
      const k = `ol-${blockKey++}`;
      blocks.push(
        <ol key={k} className="md-list">
          {items.map((item, j) => <li key={`${k}-${j}`}>{renderInline(item, `${k}-${j}`)}</li>)}
        </ol>,
      );
      continue;
    }

    // Paragraph until blank line or block start.
    const para: string[] = [];
    while (
      i < lines.length
      && lines[i].trim() !== ""
      && !/^```/.test(lines[i])
      && !/^#{1,4}\s+/.test(lines[i])
      && !lines[i].startsWith(">")
      && !/^\s*[-*•]\s+/.test(lines[i])
      && !/^\s*\d+\.\s+/.test(lines[i])
      && !/^---+\s*$/.test(lines[i])
    ) {
      para.push(lines[i]);
      i++;
    }
    const pk = `p-${blockKey++}`;
    blocks.push(
      <p key={pk} className="md-p">
        {para.map((pl, j) => (
          <Fragment key={`${pk}-${j}`}>
            {j > 0 && <br />}
            {renderInline(pl, `${pk}-${j}`)}
          </Fragment>
        ))}
      </p>,
    );
  }

  return <div className="md-root">{blocks}</div>;
}
