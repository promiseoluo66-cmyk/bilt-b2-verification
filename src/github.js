/**
 * Dispatch a Bilt task to the main-boss workflow.
 *
 * This module targets the backward-compatible workflow_dispatch contract:
 * task, agent_id, dry_run and project_id are the existing inputs; the remaining
 * inputs are added by the separately authorized main-boss contract PR.
 *
 * GitHub workflow_dispatch accepts string inputs. Keep all values strings.
 * The callback secret is sent only as a workflow input and must never be
 * included in logs, issue comments, or worker repository_dispatch payloads.
 */

const GITHUB_API = "https://api.github.com";
const DEFAULT_REPOSITORY = "promiseoluo66-cmyk/main-boss";
const DEFAULT_WORKFLOW = "boss.yml";
const DEFAULT_REF = "main";
const DEFAULT_WORKSPACE_PREFIX = "projects";
const MAX_PROMPT_LENGTH = 10_000;
const SAFE_ID = /^[A-Za-z0-9-]{8,80}$/;
const SAFE_PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_WORKSPACE_PREFIX = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;

function requiredString(value, name) {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`${name} is required.`);
  }
  return value.trim();
}

function positiveInteger(value, name) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new TypeError(`${name} must be a positive safe integer.`);
  }
  return String(number);
}

function validateRepository(value) {
  const repository = requiredString(value, "MAIN_BOSS_REPOSITORY");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new TypeError("MAIN_BOSS_REPOSITORY must use owner/repository format.");
  }
  return repository;
}

function validateCallbackUrl(value) {
  if (value == null || value === "") return "";
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError("callbackUrl must be a valid HTTPS URL.");
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== "api.bilt.app" ||
    url.host !== "api.bilt.app" ||
    url.username ||
    url.password
  ) {
    throw new TypeError("callbackUrl must use HTTPS on api.bilt.app without credentials.");
  }
  return url.toString();
}

/**
 * @param {object} env Cloudflare Worker bindings/secrets.
 * @param {object} input {
 *   taskId, prompt, maxTokens, maxLlmCalls, taskType,
 *   projectId?, workspacePrefix?, callbackUrl?
 * }
 */
export async function dispatchTask(env, input) {
  if (!env) throw new TypeError("Worker environment is required.");

  const token = requiredString(env.GH_PAT || env.GITHUB_TOKEN, "GH_PAT");
  const repository = validateRepository(
    env.MAIN_BOSS_REPOSITORY || DEFAULT_REPOSITORY,
  );
  const workflow = requiredString(
    env.MAIN_BOSS_WORKFLOW || DEFAULT_WORKFLOW,
    "MAIN_BOSS_WORKFLOW",
  );
  if (!/^[A-Za-z0-9_.-]+$/.test(workflow)) {
    throw new TypeError("MAIN_BOSS_WORKFLOW must be a workflow filename or ID.");
  }
  const ref = requiredString(env.MAIN_BOSS_REF || DEFAULT_REF, "MAIN_BOSS_REF");

  const taskId = requiredString(input?.taskId, "taskId");
  if (!SAFE_ID.test(taskId)) {
    throw new TypeError("taskId must contain 8-80 safe identifier characters.");
  }

  const prompt = requiredString(input?.prompt, "prompt");
  if (prompt.length > MAX_PROMPT_LENGTH) {
    throw new TypeError(`prompt must not exceed ${MAX_PROMPT_LENGTH} characters.`);
  }

  const requestedTaskType = input?.taskType ?? "small";
  if (!["tiny", "small", "heavy"].includes(requestedTaskType)) {
    throw new TypeError("taskType must be tiny, small, or heavy.");
  }
  // The current main-boss workflow contract accepts small | heavy. Tiny tasks
  // use the small worker route; their lower budgets still constrain execution.
  const workflowTaskType = requestedTaskType === "heavy" ? "heavy" : "small";

  const projectId = input?.projectId == null || input.projectId === ""
    ? taskId
    : String(input.projectId);
  if (!SAFE_PROJECT_ID.test(projectId)) {
    throw new TypeError("projectId must contain 1-128 safe identifier characters.");
  }

  const workspacePrefix = input?.workspacePrefix == null || input.workspacePrefix === ""
    ? DEFAULT_WORKSPACE_PREFIX
    : String(input.workspacePrefix);
  if (!SAFE_WORKSPACE_PREFIX.test(workspacePrefix) || workspacePrefix.includes("..")) {
    throw new TypeError("workspacePrefix contains unsupported characters.");
  }

  const callbackUrl = validateCallbackUrl(input?.callbackUrl);
  const workflowInputs = {
    task: prompt,
    agent_id: "1",
    dry_run: "false",
    project_id: projectId,
    task_id: taskId,
    max_tokens: positiveInteger(input?.maxTokens, "maxTokens"),
    max_llm_calls: positiveInteger(input?.maxLlmCalls, "maxLlmCalls"),
    task_type: workflowTaskType,
    workspace_prefix: workspacePrefix,
    callback_url: callbackUrl,
  };

  const url = `${GITHUB_API}/repos/${repository}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ref, inputs: workflowInputs }),
  });

  if (!response.ok) {
    // GitHub errors can contain request details. Do not echo input values or
    // credentials; expose only status and a bounded, sanitized diagnostic.
    const detail = (await response.text()).replace(/[\r\n\t]+/g, " ").slice(0, 500);
    throw new Error(
      `main-boss workflow dispatch failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`,
    );
  }

  return {
    ok: true,
    taskId,
    projectId,
    repository,
    workflow,
    httpStatus: response.status,
  };
}
