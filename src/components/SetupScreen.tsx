import { useState, type ReactNode } from "react";
import { Check, Circle, Loader2, X } from "lucide-react";
import { AGENT_CLI_IDS, AGENT_CLI_PACKAGES, formatMegabytes, type AgentCliId } from "../sandbox/agentInstall";

/** What a first visit downloads before the VM is usable (measured, see README). */
export const LINUX_FIRST_BOOT_BYTES = 86_000_000;

/** "later" asks for nothing during setup. It is the default, so the page never opens on a secret field. */
export type SignInMethod = "later" | "key" | "subscription";

export interface SetupChoices {
  agents: Record<AgentCliId, { enabled: boolean; method: SignInMethod; apiKey: string }>;
  demoProject: boolean;
}

export type SetupStepStatus = "pending" | "active" | "done" | "error";

export interface SetupStep {
  id: "boot" | AgentCliId;
  label: string;
  status: SetupStepStatus;
  /** Short progress text, for example "84 MB / 176 MB". */
  detail?: string;
  /** 0 to 100 while a download is running. */
  percent?: number;
}

export interface SetupRun {
  steps: SetupStep[];
  /** Set when a step failed. The run has stopped and waits for the user. */
  error: { stepId: SetupStep["id"]; message: string } | null;
}

interface SetupScreenProps {
  /** "setup" is the first-run flow. "resume" asks a phone before it downloads the VM again. */
  mode: "setup" | "resume";
  /** False when this build has no network relay, so the CLIs cannot open a sign-in page. */
  subscriptionAvailable: boolean;
  run: SetupRun | null;
  onRun: (choices: SetupChoices) => void;
  /** Leave setup with whatever finished. Offered after a failed install. */
  onContinue: () => void;
  onSkip: () => void;
  onResume: (remember: boolean) => void;
}

interface AgentCopy {
  keyLabel: string;
  keyPlaceholder: string;
  /** The only host the page sends this key to. */
  apiHost: string;
  keysUrl: string;
  keysSite: string;
  /** What the subscription is called, and where the vendor's own sign-in page is. */
  plan: string;
  signInSite: string;
  signInCommand: string;
}

const AGENT_COPY: Record<AgentCliId, AgentCopy> = {
  claude: {
    keyLabel: "Anthropic API key",
    keyPlaceholder: "sk-ant-…",
    apiHost: "api.anthropic.com",
    keysUrl: "https://platform.claude.com/settings/keys",
    keysSite: "platform.claude.com",
    plan: "Claude subscription",
    signInSite: "claude.ai",
    signInCommand: "claude auth login",
  },
  codex: {
    keyLabel: "OpenAI API key",
    keyPlaceholder: "sk-…",
    apiHost: "api.openai.com",
    keysUrl: "https://platform.openai.com/api-keys",
    keysSite: "platform.openai.com",
    plan: "ChatGPT plan",
    signInSite: "auth.openai.com",
    signInCommand: "codex login --device-auth",
  },
};

const SIGN_IN_METHODS: Array<{ method: SignInMethod; label: string }> = [
  { method: "later", label: "Later" },
  { method: "key", label: "API key" },
  { method: "subscription", label: "Subscription" },
];

/** Links point at the commit this build was made from, so a reader checks the code that is running. */
const SOURCE_REF = __WC_COMMIT__ || "main";
const SOURCE_URL = `${__WC_REPO_URL__}/tree/${SOURCE_REF}`;
const KEY_CODE_URL = `${__WC_REPO_URL__}/blob/${SOURCE_REF}/src/controlPlane/vsockApiBridge.ts`;
const RELAY_DOCS_URL = `${__WC_REPO_URL__}#guest-networking`;

function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

const BROWSER_NOTE = "Needs Chrome or Edge 137+, Firefox 153+, or Safari 27+.";

function StepIcon({ status }: { status: SetupStepStatus }) {
  if (status === "active") return <Loader2 size={15} className="spin" />;
  if (status === "done") return <Check size={15} color="var(--green)" />;
  if (status === "error") return <X size={15} color="var(--red)" />;
  return <Circle size={15} color="var(--text-dim)" />;
}

export function SetupScreen({
  mode,
  subscriptionAvailable,
  run,
  onRun,
  onContinue,
  onSkip,
  onResume,
}: SetupScreenProps) {
  const [choices, setChoices] = useState<SetupChoices>({
    agents: {
      claude: { enabled: false, method: "later", apiKey: "" },
      codex: { enabled: false, method: "later", apiKey: "" },
    },
    demoProject: false,
  });
  const [remember, setRemember] = useState(false);

  const patchAgent = (id: AgentCliId, patch: Partial<SetupChoices["agents"][AgentCliId]>) =>
    setChoices((prev) => ({ ...prev, agents: { ...prev.agents, [id]: { ...prev.agents[id], ...patch } } }));

  if (mode === "resume") {
    return (
      <div className="setup-screen">
        <div className="setup-column">
          <header className="setup-head">
            <span className="t3-logo">WC</span>
            <h1 className="setup-title">Boot Linux?</h1>
            <p className="setup-lede">
              WASMCode runs a Linux VM in this tab. Booting it can download up to{" "}
              {formatMegabytes(LINUX_FIRST_BOOT_BYTES)}, so it waits for you on a phone.
            </p>
          </header>
          <label className="setup-check">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            <span>Boot automatically on this device from now on</span>
          </label>
          <div className="setup-actions">
            <button className="btn btn-primary setup-primary" onClick={() => onResume(remember)}>
              Boot Linux
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (run) {
    const failed = run.error;
    const bootFailed = failed?.stepId === "boot";
    return (
      <div className="setup-screen">
        <div className="setup-column">
          <header className="setup-head">
            <span className="t3-logo">WC</span>
            <h1 className="setup-title">{failed ? "Setup stopped" : "Setting up"}</h1>
            <p className="setup-lede">
              {failed
                ? "One step failed. Nothing you entered was lost."
                : "Keep this tab open. Later visits skip the downloads."}
            </p>
          </header>

          <ol className="setup-steps">
            {run.steps.map((step) => (
              <li key={step.id} className={`setup-step ${step.status}`}>
                <span className="setup-step-icon">
                  <StepIcon status={step.status} />
                </span>
                <span className="setup-step-body">
                  <span className="setup-step-label">{step.label}</span>
                  {step.detail && <span className="setup-step-detail">{step.detail}</span>}
                  {step.status === "active" && step.percent !== undefined && (
                    <span
                      className="setup-bar"
                      role="progressbar"
                      aria-label={`${step.label} progress`}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={step.percent}
                    >
                      <span style={{ width: `${step.percent}%` }} />
                    </span>
                  )}
                </span>
              </li>
            ))}
          </ol>

          {failed && (
            <>
              <div className="setup-error" role="alert">
                {failed.message}
                {bootFailed && <span className="setup-error-note">{BROWSER_NOTE}</span>}
              </div>
              <div className="setup-actions">
                <button className="btn btn-primary setup-primary" onClick={() => onRun(choices)}>
                  Try again
                </button>
                {!bootFailed && (
                  <button className="btn btn-ghost" onClick={onContinue}>
                    Continue without it
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  const selected = AGENT_CLI_IDS.filter((id) => choices.agents[id].enabled);
  const totalBytes =
    LINUX_FIRST_BOOT_BYTES + selected.reduce((sum, id) => sum + AGENT_CLI_PACKAGES[id].tarballBytes, 0);
  const sizeParts = [
    `Linux ${formatMegabytes(LINUX_FIRST_BOOT_BYTES)}`,
    ...selected.map((id) => `${AGENT_CLI_PACKAGES[id].label} ${formatMegabytes(AGENT_CLI_PACKAGES[id].tarballBytes)}`),
  ];

  return (
    <div className="setup-screen">
      <form
        className="setup-column"
        onSubmit={(e) => {
          e.preventDefault();
          onRun(choices);
        }}
      >
        <header className="setup-head">
          <span className="t3-logo">WC</span>
          <h1 className="setup-title">Set up WASMCode</h1>
          <p className="setup-lede">
            Claude Code and Codex, running in a Linux VM inside this tab. Nothing is installed on your computer.
          </p>
        </header>

        <fieldset className="setup-group">
          <legend>Agents</legend>
          <div className="setup-list">
            {AGENT_CLI_IDS.map((id) => {
              const pkg = AGENT_CLI_PACKAGES[id];
              const agent = choices.agents[id];
              const copy = AGENT_COPY[id];
              return (
                <div key={id} className={`setup-option ${agent.enabled ? "on" : ""}`}>
                  <label className="setup-option-head">
                    <input
                      type="checkbox"
                      checked={agent.enabled}
                      onChange={(e) => patchAgent(id, { enabled: e.target.checked })}
                    />
                    <span className="setup-option-text">
                      <span className="setup-option-name">{pkg.label}</span>
                      <span className="setup-option-meta">
                        {pkg.vendor}&apos;s CLI, version {pkg.version}, from npm
                      </span>
                    </span>
                    <span className="setup-option-size">{formatMegabytes(pkg.tarballBytes)}</span>
                  </label>

                  {agent.enabled && (
                    <div className="setup-option-body">
                      <div className="setup-segment" role="radiogroup" aria-label={`${pkg.label} sign-in`}>
                        {SIGN_IN_METHODS.map(({ method, label }) => (
                          <button
                            key={method}
                            type="button"
                            role="radio"
                            aria-checked={agent.method === method}
                            className={agent.method === method ? "on" : ""}
                            onClick={() => patchAgent(id, { method })}
                          >
                            {label}
                          </button>
                        ))}
                      </div>

                      {agent.method === "later" && (
                        <p className="setup-note">
                          Setup asks for nothing. Sign in when you want to run {pkg.label}: add a key under Settings,
                          Providers
                          {subscriptionAvailable && (
                            <>
                              , or run <code>{copy.signInCommand}</code> in the terminal
                            </>
                          )}
                          .
                        </p>
                      )}

                      {agent.method === "key" && (
                        <>
                          <label className="setup-field">
                            <span>{copy.keyLabel}</span>
                            <input
                              type="password"
                              autoComplete="off"
                              spellCheck={false}
                              placeholder={copy.keyPlaceholder}
                              value={agent.apiKey}
                              aria-describedby={`setup-key-note-${id}`}
                              onChange={(e) => patchAgent(id, { apiKey: e.target.value })}
                            />
                          </label>
                          <ul className="setup-facts" id={`setup-key-note-${id}`}>
                            <li>The key stays in this browser&apos;s local storage. It never enters the VM.</li>
                            <li>
                              This page sends it only to <code>{copy.apiHost}</code>.{" "}
                              <ExternalLink href={KEY_CODE_URL}>Read the code that does it</ExternalLink>.
                            </li>
                            <li>
                              Use a key with a spending limit, and revoke it when you are done.{" "}
                              <ExternalLink href={copy.keysUrl}>Create one at {copy.keysSite}</ExternalLink>.
                            </li>
                          </ul>
                        </>
                      )}

                      {agent.method === "subscription" &&
                        (subscriptionAvailable ? (
                          <ul className="setup-facts">
                            <li>
                              After setup, the terminal runs <code>{copy.signInCommand}</code> and shows a link.
                            </li>
                            <li>
                              You sign in to your {copy.plan} on <code>{copy.signInSite}</code>, in your own browser
                              tab. This page never sees your password.
                            </li>
                            <li>{pkg.label} keeps its token on the VM&apos;s disk, in this browser.</li>
                          </ul>
                        ) : (
                          <p className="setup-note setup-unavailable" role="status">
                            <strong>Not available on this site.</strong> {pkg.label} signs in to your {copy.plan} from
                            inside the VM, and this site gives the VM no internet access. Setup installs {pkg.label}{" "}
                            and leaves it signed out. Use an API key here, or{" "}
                            <ExternalLink href={RELAY_DOCS_URL}>run WASMCode with a network relay</ExternalLink>.
                          </p>
                        ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </fieldset>

        <fieldset className="setup-group">
          <legend>Workspace</legend>
          <div className="setup-list">
            <label className="setup-option-head">
              <input
                type="radio"
                name="setup-workspace"
                checked={!choices.demoProject}
                onChange={() => setChoices((prev) => ({ ...prev, demoProject: false }))}
              />
              <span className="setup-option-text">
                <span className="setup-option-name">Empty workspace</span>
                <span className="setup-option-meta">Open a folder or drop files in once you are in.</span>
              </span>
            </label>
            <label className="setup-option-head">
              <input
                type="radio"
                name="setup-workspace"
                checked={choices.demoProject}
                onChange={() => setChoices((prev) => ({ ...prev, demoProject: true }))}
              />
              <span className="setup-option-text">
                <span className="setup-option-name">Demo project</span>
                <span className="setup-option-meta">
                  A small Python repo with a failing test.
                  {selected.length === 0 && " A scripted agent fixes it, so you need no key."}
                </span>
              </span>
            </label>
          </div>
        </fieldset>

        <div className="setup-actions">
          <button type="submit" className="btn btn-primary setup-primary">
            {selected.length > 0 ? "Boot Linux and install" : "Boot Linux"}
          </button>
          <button type="button" className="btn btn-ghost" onClick={onSkip}>
            Skip setup
          </button>
        </div>
        <p className="setup-note">
          Downloads about {formatMegabytes(totalBytes)}: {sizeParts.join(", ")}. {BROWSER_NOTE}
        </p>
        <p className="setup-note setup-source">
          Open source under the MIT License. <ExternalLink href={SOURCE_URL}>Read the source</ExternalLink>
          {__WC_COMMIT__ && (
            <>
              {" "}
              for this build, commit <code>{__WC_COMMIT__.slice(0, 7)}</code>
            </>
          )}
          .
        </p>
      </form>
    </div>
  );
}
