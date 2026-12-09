// Settings, in tabs. Sunday's tabs show only to people who use Sunday; when
// connected to the running engine, one fast local snapshot loads Privacy,
// Background and Activity cleanly while tabs backed by external CLIs load
// lazily on demand.
import { memo, useCallback, useEffect, useState, type ReactNode } from "react";
import { bridge, type App, type AuditEntry, type BackgroundState, type BackgroundStatus, type BrokerState, type CodingAgentsState, type MemoryState, type SundayStatus } from "./api";
import { ActivitySettings } from "./Activity";
import { CodingAgentsSettings } from "./CodingAgents";
import { GeneralSettings } from "./General";
import { MemorySettings } from "./Memory";
import { PrivacySettings } from "./Privacy";
import { SundaySettings } from "./Sunday";

export type SettingsTab = "general" | "sunday" | "privacy" | "agents" | "memory" | "activity";

const TABS: { id: SettingsTab; label: string; sunday?: true }[] = [
  { id: "general", label: "General" },
  { id: "sunday", label: "Sunday", sunday: true },
  { id: "privacy", label: "Privacy", sunday: true },
  { id: "agents", label: "Coding agents", sunday: true },
  { id: "memory", label: "Memory", sunday: true },
  { id: "activity", label: "Activity" },
];

export const Settings = memo(function Settings(props: {
  tab: SettingsTab;
  onTab: (tab: SettingsTab) => void;
  /** The user uses Sunday. */
  sunday: boolean;
  status: SundayStatus | null;
  busy?: string;
  apps: App[];
  onConnect: (connect: boolean) => void;
  onOpenPage: (route: string) => void;
  onWikiChange?: (enabled: boolean) => void;
  onStopUsing: () => void;
  onRemove: () => void;
  background: BackgroundState | null;
  onBackground: (state: BackgroundState) => void;
}) {
  const [snapshotState, setSnapshotState] = useState<{
    ready: boolean;
    broker: BrokerState | null;
    background: BackgroundStatus | null;
    audit: AuditEntry[] | null;
    codingAgents: CodingAgentsState | null;
    memory: MemoryState | null;
  }>({
    ready: !bridge?.settingsSnapshot,
    broker: null,
    background: null,
    audit: null,
    codingAgents: null,
    memory: null,
  });
  const [revisited, setRevisited] = useState<Partial<Record<SettingsTab, boolean>>>({});

  useEffect(() => {
    const read = bridge?.settingsSnapshot;
    if (!read) return;
    let alive = true;
    void read().then(
      (data) => {
        if (!alive) return;
        setSnapshotState((s) => ({
          ...s,
          ready: true,
          broker: data?.broker ?? s.broker,
          background: data?.background ?? s.background,
          audit: data?.audit ?? s.audit,
        }));
      },
      () => { if (alive) setSnapshotState((s) => ({ ...s, ready: true })); },
    );
    return () => { alive = false; };
  }, []);

  const updateBroker = useCallback((broker: BrokerState) =>
    setSnapshotState((s) => ({ ...s, broker })), []);
  const updateAgents = useCallback((codingAgents: CodingAgentsState) =>
    setSnapshotState((s) => ({ ...s, codingAgents })), []);
  const updateMemory = useCallback((memory: MemoryState) =>
    setSnapshotState((s) => ({ ...s, memory })), []);
  const updateBackground = useCallback((background: BackgroundStatus) =>
    setSnapshotState((s) => ({ ...s, background })), []);
  const updateAudit = useCallback((audit: AuditEntry[]) =>
    setSnapshotState((s) => ({ ...s, audit })), []);

  const invalidateAudit = useCallback(() =>
    setSnapshotState((s) => ({ ...s, audit: null })), []);
  const invalidateBrokerAndAudit = useCallback(() =>
    setSnapshotState((s) => ({ ...s, broker: null, audit: null })), []);

  useEffect(() => {
    const offs = [
      bridge?.onCatalogChanged?.(invalidateAudit),
      bridge?.onSundayChanged?.(invalidateAudit),
      bridge?.onBackgroundChanged?.(invalidateAudit),
    ];
    return () => { offs.forEach((off) => off?.()); };
  }, [invalidateAudit]);

  const tabs = TABS.filter((t) => props.sunday || !t.sunday);
  const tab = tabs.find((t) => t.id === props.tab) ?? tabs[0];
  const { onTab } = props;
  const selectTab = useCallback((next: SettingsTab) => {
    if (next !== tab.id) {
      setRevisited((prev) => (prev[tab.id] ? prev : { ...prev, [tab.id]: true }));
    }
    onTab(next);
  }, [tab.id, onTab]);

  const content: Record<SettingsTab, () => ReactNode> = {
    general: () => <GeneralSettings sunday={props.sunday} />,
    sunday: () => <SundaySettings status={props.status} busy={props.busy} onConnect={props.onConnect}
      onOpenPage={props.onOpenPage} onStopUsing={props.onStopUsing} onRemove={props.onRemove} />,
    privacy: () => <PrivacySettings initial={snapshotState.broker} ready={snapshotState.ready}
      revalidate={!!revisited.privacy} onUpdate={updateBroker} onMutate={invalidateAudit} />,
    agents: () => <CodingAgentsSettings apps={props.apps} initial={snapshotState.codingAgents}
      revalidate={!!revisited.agents} onUpdate={updateAgents} onMutate={invalidateBrokerAndAudit} />,
    memory: () => <MemorySettings background={props.background} onBackground={props.onBackground}
      onOpenPage={props.onOpenPage} onWikiChange={props.onWikiChange}
      initialMemory={snapshotState.memory} initialBackground={snapshotState.background} ready={snapshotState.ready}
      revalidateMemory={!!revisited.memory} revalidateBackground={!!revisited.memory}
      onUpdateMemory={updateMemory} onUpdateBackground={updateBackground}
      onMutateMemory={invalidateBrokerAndAudit} onMutateBackground={invalidateAudit} />,
    activity: () => <ActivitySettings initial={snapshotState.audit} ready={snapshotState.ready}
      revalidate={!!revisited.activity} onUpdate={updateAudit} />,
  };
  return (
    <section className="page">
      <header className="page-head"><h1>Settings</h1></header>
      <div className="tablist" role="tablist" aria-label="Settings">
        {tabs.map((t) => (
          <button key={t.id} role="tab" aria-selected={t.id === tab.id} onClick={() => selectTab(t.id)}>{t.label}</button>
        ))}
      </div>
      <div className="tabpanel" role="tabpanel" aria-label={tab.label}>{content[tab.id]()}</div>
    </section>
  );
});
