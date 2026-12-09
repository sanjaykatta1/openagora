// Settings, in tabs. Sunday's tabs show only to people who use Sunday; when
// connected to the running engine, one snapshot IPC loads every tab cleanly.
import { memo, useCallback, useEffect, useState, type ReactNode } from "react";
import { bridge, type App, type AuditEntry, type BackgroundState, type BackgroundStatus, type BrokerState, type CodingAgentsState, type MemoryState, type SettingsSnapshot, type SundayStatus } from "./api";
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
  onStopUsing: () => void;
  onRemove: () => void;
  onBackground: (state: BackgroundState) => void;
}) {
  const [snapshotState, setSnapshotState] = useState<{ ready: boolean; data: SettingsSnapshot | null }>({
    ready: !bridge?.settingsSnapshot,
    data: null,
  });

  useEffect(() => {
    const read = bridge?.settingsSnapshot;
    if (!read) return;
    let alive = true;
    void read().then(
      (data) => { if (alive) setSnapshotState({ ready: true, data }); },
      () => { if (alive) setSnapshotState({ ready: true, data: null }); },
    );
    return () => { alive = false; };
  }, []);

  const updateBroker = useCallback((broker: BrokerState) =>
    setSnapshotState((s) => (s.data ? { ...s, data: { ...s.data, broker } } : s)), []);
  const updateAgents = useCallback((codingAgents: CodingAgentsState) =>
    setSnapshotState((s) => (s.data ? { ...s, data: { ...s.data, codingAgents } } : s)), []);
  const updateMemory = useCallback((memory: MemoryState) =>
    setSnapshotState((s) => (s.data ? { ...s, data: { ...s.data, memory } } : s)), []);
  const updateBackground = useCallback((background: BackgroundStatus) =>
    setSnapshotState((s) => (s.data ? { ...s, data: { ...s.data, background } } : s)), []);
  const updateAudit = useCallback((audit: AuditEntry[]) =>
    setSnapshotState((s) => (s.data ? { ...s, data: { ...s.data, audit } } : s)), []);

  const snapshot = snapshotState.data;
  const effectiveSunday = props.status ?? snapshot?.sunday ?? null;
  const tabs = TABS.filter((t) => props.sunday || !t.sunday);
  const tab = tabs.find((t) => t.id === props.tab) ?? tabs[0];
  const content: Record<SettingsTab, () => ReactNode> = {
    general: () => <GeneralSettings sunday={props.sunday} />,
    sunday: () => <SundaySettings status={effectiveSunday} busy={props.busy} onConnect={props.onConnect}
      onOpenPage={props.onOpenPage} onStopUsing={props.onStopUsing} onRemove={props.onRemove} />,
    privacy: () => <PrivacySettings initial={snapshot?.broker} ready={snapshotState.ready} onUpdate={updateBroker} />,
    agents: () => <CodingAgentsSettings apps={props.apps} initial={snapshot?.codingAgents} ready={snapshotState.ready} onUpdate={updateAgents} />,
    memory: () => <MemorySettings onBackground={props.onBackground} initialMemory={snapshot?.memory}
      initialBackground={snapshot?.background} ready={snapshotState.ready} onUpdateMemory={updateMemory} onUpdateBackground={updateBackground} />,
    activity: () => <ActivitySettings initial={snapshot?.audit} ready={snapshotState.ready} onUpdate={updateAudit} />,
  };
  return (
    <section className="page">
      <header className="page-head"><h1>Settings</h1></header>
      <div className="tablist" role="tablist" aria-label="Settings">
        {tabs.map((t) => (
          <button key={t.id} role="tab" aria-selected={t.id === tab.id} onClick={() => props.onTab(t.id)}>{t.label}</button>
        ))}
      </div>
      <div className="tabpanel" role="tabpanel" aria-label={tab.label}>{content[tab.id]()}</div>
    </section>
  );
});
