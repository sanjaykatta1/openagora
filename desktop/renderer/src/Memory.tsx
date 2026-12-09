// Settings → Memory: what Sunday remembers. Hermes's built-in memory is
// always on; long-term memory (Holographic), Memory Wiki (`hermes-memory-wiki`),
// the digest that keeps memory fresh, and background mode are the user's
// choice, each set up with the exact commands shown first. The engine runs
// them, and writes them to the audit log.
import { memo, useCallback, useState } from "react";
import { bridge, type BackgroundState, type BackgroundStatus, type MemoryState } from "./api";
import { BackgroundSettings } from "./Background";
import { Commands, Dialog, Row, SwitchRow, useAction, useEngine } from "./ui";

interface Asking {
  title: string;
  text?: string;
  commands: string[];
  confirm: string;
  run: () => Promise<unknown>;
}

const DIGEST = "hermes -p sunday -z \"OpenAgora digest…\" -s openagora-memory -t memory,mcp-openagora";

export const MemorySettings = memo(function MemorySettings(props: {
  background?: BackgroundState | null;
  onBackground: (state: BackgroundState) => void;
  onOpenPage: (route: string) => void;
  onWikiChange?: (enabled: boolean) => void;
  initialMemory?: MemoryState | null;
  initialBackground?: BackgroundStatus | null;
  ready?: boolean;
  revalidateMemory?: boolean;
  revalidateBackground?: boolean;
  onUpdateMemory?: (value: MemoryState) => void;
  onUpdateBackground?: (value: BackgroundStatus) => void;
  onMutateMemory?: () => void;
  onMutateBackground?: () => void;
}) {
  const { onMutateMemory } = props;
  const [state, reload] = useEngine((b) => b.memory.state(), {
    initial: props.initialMemory,
    revalidate: props.revalidateMemory,
    onUpdate: props.onUpdateMemory,
  });
  const after = useCallback(async () => {
    await reload();
    onMutateMemory?.();
  }, [reload, onMutateMemory]);
  const { run, busy } = useAction(after);
  const [asking, setAsking] = useState<Asking | null>(null);
  if (!bridge) return null;
  const provider = state?.providers.find((p) => p.id === state.provider);
  const offered = state?.providers[0];
  const wiki = state?.wiki;
  const agents = state?.sessions.map((s) => s.name) ?? [];

  const askUse = () => offered && setAsking({
    title: `Use ${offered.name} for long-term memory?`,
    commands: offered.commands,
    confirm: `Use ${offered.name}`,
    run: () => bridge!.memory.use(offered.id),
  });
  const askOff = () => setAsking({
    title: "Back to built-in memory?",
    commands: ["hermes -p sunday memory off"],
    confirm: "Turn off",
    run: () => bridge!.memory.off(),
  });
  const toggleWiki = async (on: boolean) => {
    const result = await bridge!.memory.wiki(on);
    if (result.ok) props.onWikiChange?.(on);
    return result;
  };
  const askWikiOn = () => wiki && setAsking({
    title: "Enable Memory Wiki?",
    text: "Adds a read-only Memory Wiki tab in Sunday’s dashboard with subject pages, daily logs from Sunday’s session history, and MEMORY.md / USER.md — zero extra model calls. If Sunday’s dashboard is already running, restart Sunday if its backend plugin routes do not load.",
    commands: wiki.enable_commands,
    confirm: "Enable",
    run: () => toggleWiki(true),
  });
  const askWikiOff = () => wiki && setAsking({
    title: "Disable Memory Wiki?",
    text: "Removes the Memory Wiki tab from Sunday’s dashboard; Sunday’s sessions and memory files stay in Sunday’s profile. Restart Sunday if you also want its backend plugin routes unloaded.",
    commands: wiki.disable_commands,
    confirm: "Disable",
    run: () => toggleWiki(false),
  });
  const askDigest = () => setAsking({
    title: "Keep Sunday’s memory up to date?",
    text: `Every two hours, Sunday reads your coding sessions${agents.length ? ` in ${agents.join(", ")}` : ""} and saves what matters. Each run uses one model turn.`,
    commands: [DIGEST],
    confirm: "Turn on",
    run: () => bridge!.memory.digest(true),
  });

  return (
    <>
      {state && <ul className="group" aria-label="Memory">
        <Row label="Long-term memory">
          <span className="value">{provider?.name ?? "Built-in"}</span>
          {provider ? <button className="btn" disabled={busy} onClick={askOff}>Turn off…</button>
            : offered && <button className="btn" disabled={busy} onClick={askUse}>Use {offered.name}…</button>}
        </Row>
        <SwitchRow label="Memory Wiki" checked={state.wiki.enabled} disabled={busy}
          onChange={(on) => (on ? askWikiOn() : askWikiOff())}>
          {state.wiki.enabled && <button className="btn" disabled={busy} aria-label="Open Memory Wiki"
            onClick={() => props.onOpenPage(state.wiki.route)}>Open</button>}
        </SwitchRow>
        <SwitchRow label="Digest" checked={state.digest} disabled={busy}
          onChange={(on) => (on ? askDigest() : void run(() => bridge!.memory.digest(false)))}>
          {state.digest && state.digest_last_run && <span className="value" title={state.digest_last_result}>
            {new Date(state.digest_last_run * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}
          </span>}
        </SwitchRow>
        {busy && <li className="row muted" role="status">Working…</li>}
      </ul>}

      <BackgroundSettings
        state={props.background}
        onChange={props.onBackground}
        initial={props.initialBackground}
        ready={props.ready}
        revalidate={props.revalidateBackground}
        onUpdate={props.onUpdateBackground}
        onMutate={props.onMutateBackground}
      />

      {state && state.sessions.length > 0 && <section>
        <h2>Coding sessions Sunday can read</h2>
        <ul className="group" aria-label="Coding sessions Sunday can read">
          {state.sessions.map((s) => (
            <Row key={s.agent} label={s.name}>
              <span className="value">{s.always ? "Always" : "Asks first"}</span>
              {s.always && <button className="btn" disabled={busy} onClick={() => void run(() => bridge!.memory.revokeSessions(s.agent))}>Take back</button>}
            </Row>
          ))}
        </ul>
      </section>}

      {asking && (
        <Dialog title={asking.title} onCancel={() => setAsking(null)} actions={<>
          <button className="btn" onClick={() => setAsking(null)}>Cancel</button>
          <button className="btn primary" autoFocus onClick={() => { setAsking(null); void run(asking.run); }}>{asking.confirm}</button>
        </>}>
          {asking.text && <p>{asking.text}</p>}
          <Commands lines={asking.commands} />
        </Dialog>
      )}
    </>
  );
});
