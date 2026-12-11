"use client";

import { useRef, useState, type KeyboardEvent } from "react";
import type { GenerationPreview, FileTreeNode } from "@/lib/types";
import { Button, Card, Badge } from "@/components/ui/primitives";

const TABS = ["tasks", "architecture", "files"] as const;
type PreviewTab = (typeof TABS)[number];

interface PreviewPanelProps {
  preview: GenerationPreview;
  onConfirm: () => void;
  onBack: () => void;
  isPublishing?: boolean;
}

export function PreviewPanel({
  preview,
  onConfirm,
  onBack,
  isPublishing = false,
}: PreviewPanelProps) {
  const [activeTab, setActiveTab] = useState<PreviewTab>("tasks");
  const tabRefs = useRef<Record<PreviewTab, HTMLButtonElement | null>>({
    tasks: null,
    architecture: null,
    files: null,
  });

  // Arrow keys wrap around, Home and End jump to the ends; the new tab is
  // selected and takes focus (automatic activation).
  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, tab: PreviewTab) => {
    const index = TABS.indexOf(tab);
    let next: number;
    if (event.key === "ArrowRight") next = (index + 1) % TABS.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = TABS.length - 1;
    else return;
    event.preventDefault();
    setActiveTab(TABS[next]);
    tabRefs.current[TABS[next]]?.focus();
  };
  const scaffoldFitVariant =
    preview.scaffoldFit?.status === "ok"
      ? "success"
      : preview.scaffoldFit?.status === "mismatch"
        ? "warning"
        : "info";
  const scaffoldFitLabel =
    preview.scaffoldFit?.status === "ok"
      ? "Scaffold fit: OK"
      : preview.scaffoldFit?.status === "mismatch"
        ? "Scaffold fit: Mismatch"
        : "Scaffold fit: Review recommended";

  const waveGroups = preview.tasks.reduce<Record<string, typeof preview.tasks>>(
    (acc, task) => {
      const wave = task.wave ?? "wave-1";
      if (!acc[wave]) acc[wave] = [];
      acc[wave].push(task);
      return acc;
    },
    {}
  );

  return (
    <div className="space-y-4">
      <Card padding="none">
        {/* Header */}
        <div className="border-b border-forge-steel p-6">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <h2 className="text-xl font-semibold text-forge-mist">{preview.projectName}</h2>
              {preview.scaffold && (
                <div className="mt-3 flex flex-wrap items-center gap-3">
                  <Badge
                    variant={preview.scaffold.status === "planning-baseline" ? "info" : "success"}
                  >
                    {preview.scaffold.label}
                  </Badge>
                  <p className="text-sm text-forge-ash">{preview.scaffold.summary}</p>
                </div>
              )}
              {preview.scaffoldFit && (
                <div className="mt-4 rounded-card border border-forge-steel bg-forge-iron/60 p-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={scaffoldFitVariant}>{scaffoldFitLabel}</Badge>
                    {preview.scaffoldFit.blueprint && (
                      <Badge>Blueprint: {preview.scaffoldFit.blueprint}</Badge>
                    )}
                    {preview.scaffoldFit.confidence && (
                      <Badge>Confidence: {preview.scaffoldFit.confidence}</Badge>
                    )}
                    {preview.scaffoldFit.agentMustCreateStructure && (
                      <Badge variant="info">Agent should verify structure</Badge>
                    )}
                    {preview.scaffoldFit.mustReviewBeforeImplementation && (
                      <Badge variant="warning">Resolve before wave 1</Badge>
                    )}
                  </div>
                  <p className="mt-3 text-sm text-forge-ash">{preview.scaffoldFit.summary}</p>
                  {preview.scaffoldFit.followUpTaskPath && (
                    <p className="mt-2 text-xs text-forge-ash">
                      Follow-up task added: <code className="font-mono">{preview.scaffoldFit.followUpTaskPath}</code>
                    </p>
                  )}
                  {preview.scaffoldFit.mustReviewBeforeImplementation && (
                    <p className="mt-2 text-xs text-warning/80">
                      Complete the blueprint-fit review in wave-0 before starting wave-1 implementation.
                    </p>
                  )}
                </div>
              )}
            </div>
            <div className="flex items-center gap-2">
              <Badge>{preview.taskCount} tasks</Badge>
              <Badge>{preview.waveCount} waves</Badge>
            </div>
          </div>
        </div>

        {/* Tabs */}
        <div className="flex border-b border-forge-steel" role="tablist" aria-label="Preview sections">
          {TABS.map((tab) => (
            <button
              key={tab}
              ref={(el) => {
                tabRefs.current[tab] = el;
              }}
              type="button"
              role="tab"
              aria-selected={activeTab === tab}
              aria-controls="preview-tabpanel"
              tabIndex={activeTab === tab ? 0 : -1}
              id={`tab-${tab}`}
              onClick={() => setActiveTab(tab)}
              onKeyDown={(event) => handleTabKeyDown(event, tab)}
              className={`px-6 py-3 text-sm font-medium capitalize transition-colors ${
                activeTab === tab
                  ? "border-b-2 border-ember text-ember"
                  : "text-forge-ash hover:text-forge-mist"
              }`}
            >
              {tab}
            </button>
          ))}
        </div>

        {/* Content */}
        <div
          className="p-6 max-h-[60vh] sm:max-h-96 overflow-y-auto"
          role="tabpanel"
          id="preview-tabpanel"
          aria-labelledby={`tab-${activeTab}`}
        >
          {activeTab === "tasks" && (
            <div className="space-y-4">
              {Object.entries(waveGroups).sort().map(([wave, tasks]) => (
                <div key={wave}>
                  <h3 className="flex items-center gap-3 mb-3">
                    <span className="font-mono text-xs font-medium text-ember uppercase tracking-widest shrink-0">
                      {wave.replace("-", " ")}
                    </span>
                    <span className="flex-1 h-px bg-forge-steel" aria-hidden="true" />
                  </h3>
                  <div className="space-y-1">
                    {tasks.map((task) => (
                      <div
                        key={task.id}
                        className="flex items-start gap-3 rounded-btn px-3 py-2 hover:bg-forge-steel/40 transition"
                      >
                        <span className="font-mono text-xs text-forge-ash w-8 mt-0.5 shrink-0">
                          {task.id}
                        </span>
                        <div className="flex-1 min-w-0">
                          <p className="text-sm text-forge-mist">{task.title}</p>
                          {task.summary && (
                            <p className="text-xs text-forge-ash mt-0.5 line-clamp-2">{task.summary}</p>
                          )}
                        </div>
                        <span className="ml-auto text-xs text-forge-ash shrink-0">{task.category}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}

          {activeTab === "architecture" && (
            <pre className="text-sm text-forge-mist whitespace-pre-wrap font-mono leading-relaxed">
              {preview.architectureOverview || "(No architecture overview generated)"}
            </pre>
          )}

          {activeTab === "files" && (
            <FileTree nodes={preview.fileTree} />
          )}
        </div>
      </Card>

      <div className="flex gap-3">
        <Button variant="secondary" size="lg" block disabled={isPublishing} onClick={onBack}>
          &lt;- Back &amp; Adjust
        </Button>
        <Button variant="success" size="lg" block disabled={isPublishing} loading={isPublishing} onClick={onConfirm}>
          {isPublishing ? "Creating repo..." : "Create GitHub Repo"}
        </Button>
      </div>
    </div>
  );
}

function FileTree({ nodes, depth = 0 }: { nodes: FileTreeNode[]; depth?: number }) {
  return (
    <div className={depth > 0 ? "ml-4 border-l border-forge-steel pl-3" : ""}>
      {nodes.map((node) => (
        <div key={node.path}>
          <div className="flex items-center gap-2 py-0.5 text-sm">
            <svg className={`w-4 h-4 shrink-0 ${node.type === "directory" ? "text-ember" : "text-forge-ash"}`} fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
              {node.type === "directory" ? (
                <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 12.75V12A2.25 2.25 0 014.5 9.75h15A2.25 2.25 0 0121.75 12v.75m-8.69-6.44l-2.12-2.12a1.5 1.5 0 00-1.061-.44H4.5A2.25 2.25 0 002.25 6v12a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9a2.25 2.25 0 00-2.25-2.25h-5.379a1.5 1.5 0 01-1.06-.44z" />
              ) : (
                <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m2.25 0H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z" />
              )}
            </svg>
            <span className={node.type === "directory" ? "text-ember-soft font-medium font-mono" : "text-forge-mist font-mono"}>
              {node.name}
            </span>
          </div>
          {node.children && node.children.length > 0 && (
            <FileTree nodes={node.children} depth={depth + 1} />
          )}
        </div>
      ))}
    </div>
  );
}
