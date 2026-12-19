import { autoContinueIfTruncated, CHAT_MAX_STEPS } from "@/lib/chat/continuation";
import { clampText, extractWidgetMutation, isRecord, previewValue, summarizeToolExecution } from "@/lib/chat/tool-summary";
import { randomUUID } from "node:crypto";
import { generateObject, generateText, stepCountIs, streamText } from "ai";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { chatAccess } from "@/lib/chat/access";
import { getAuthContext } from "@/lib/auth/guard";
import { artifactPrincipal } from "@/lib/chat/artifacts";
import {
  registerActiveChatStream,
  releaseActiveChatStream,
} from "@/lib/assistant/chat-stream-registry";
import { buildAssistantContext } from "@/lib/assistant/context";
import { tryHandleDeviceChatAction } from "@/lib/assistant/device-actions";
import { maybeUpdateOperatorNotes } from "@/lib/assistant/operator-notes";
import { buildStewardSystemPrompt } from "@/lib/assistant/prompt";
import { buildAdapterSkillTools } from "@/lib/assistant/tool-skills";
import {
  planWidgetRoute,
  type WidgetRoutePlan,
} from "@/lib/assistant/widget-routing";
import {
  buildOnboardingSystemPrompt,
  isOnboardingSession,
  type OnboardingSynthesis,
  synthesizeOnboardingModel,
} from "@/lib/adoption/conversation";
import {
  getDeviceAdoptionSnapshot,
  updateDeviceOnboardingDraft,
} from "@/lib/adoption/orchestrator";
import {
  buildDraftSeedFromSynthesis,
  hasDraftProposalContent,
} from "@/lib/adoption/onboarding-contract";
import { normalizeChatError } from "@/lib/chat/errors";
import { summarizeDeviceContractForPrompt } from "@/lib/devices/contract-management";
import { getDefaultProvider } from "@/lib/llm/config";
import { buildLanguageModel } from "@/lib/llm/providers";
import { createToolCallRepair } from "@/lib/llm/tool-call-repair";
import { missionRepository } from "@/lib/missions/repository";
import { buildMissionPromptContext } from "@/lib/missions/service";
import { getDeviceAdoptionStatus } from "@/lib/state/device-adoption";
import { stateStore } from "@/lib/state/store";
import type {
  ChatMessageMetadata,
  ChatToolOnboardingMutation,
  ChatToolEvent,
  ChatToolEventKind,
  Device,
  LLMProvider,
} from "@/lib/state/types";
import { generateAndStoreDeviceWidget } from "@/lib/widgets/generator";

const CHAT_MAX_OUTPUT_TOKENS = 8_000;
const ONBOARDING_MAX_OUTPUT_TOKENS = 12_000;
const CHAT_MAX_ACTIVE_TOOLS = 12;

const ToolShortlistSchema = z.object({
  selectedToolNames: z.array(z.string().min(1)).max(CHAT_MAX_ACTIVE_TOOLS).default([]),
});

export const runtime = "nodejs";

const schema = z.object({
  input: z.string().min(1),
  provider: z.string().min(1).optional(),
  model: z.string().optional(),
  sessionId: z.string().optional(),
  deliveryId: z.string().uuid().optional(),
  stream: z.boolean().optional(),
  suppressUserMessage: z.boolean().optional(),
});

function isStreamClosureError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /controller is already closed|stream is not in a writable state|invalid state/i.test(message);
}

function isAbortError(error: unknown): boolean {
  if (error instanceof DOMException) {
    return error.name === "AbortError";
  }

  if (error instanceof Error) {
    return error.name === "AbortError" || /aborted|aborterror/i.test(error.message);
  }

  return false;
}

function collapseWhitespaceForStreamMerge(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function reconcileStreamedAssistantText(streamed: string, candidate?: string): string {
  const finalText = typeof candidate === "string" ? candidate : "";
  if (streamed.length === 0) {
    return finalText;
  }
  if (finalText.length === 0) {
    return streamed;
  }
  if (finalText === streamed) {
    return finalText;
  }
  if (finalText.startsWith(streamed)) {
    return finalText;
  }
  if (streamed.startsWith(finalText)) {
    return streamed;
  }

  const normalizedStreamed = collapseWhitespaceForStreamMerge(streamed);
  const normalizedFinal = collapseWhitespaceForStreamMerge(finalText);
  if (normalizedFinal.startsWith(normalizedStreamed)) {
    return finalText;
  }
  if (normalizedStreamed.startsWith(normalizedFinal)) {
    return streamed;
  }

  return finalText.length >= streamed.length ? finalText : streamed;
}

function appendedAssistantDelta(previous: string, next: string): string {
  if (previous.length === 0) {
    return next;
  }
  return next.startsWith(previous) ? next.slice(previous.length) : "";
}

function humanizeToolName(toolName: string): string {
  return toolName
    .replace(/^steward[_-]/, "")
    .replace(/^skill[_-]/, "")
    .split(/[_-]+/)
    .filter((part) => part.length > 0)
    .map((part) => part[0]?.toUpperCase() + part.slice(1))
    .join(" ");
}

async function executePlannedWidgetAction(args: {
  plan: WidgetRoutePlan;
  attachedDeviceId: string;
  attachedDeviceName: string;
  provider: LLMProvider;
  model?: string;
  verificationMode?: "strict" | "warn-on-connectivity";
}): Promise<unknown> {
  if (args.plan.route !== "widget") {
    throw new Error("Widget route plan is not executable.");
  }

  const toolArgs = args.plan.toolArgs;
  const resolveWidget = (widgetId?: string, widgetSlug?: string) => {
    if (widgetId) {
      const widget = stateStore.getDeviceWidgetById(widgetId);
      return widget && widget.deviceId === args.attachedDeviceId ? widget : null;
    }
    if (widgetSlug) {
      return stateStore.getDeviceWidgetBySlug(args.attachedDeviceId, widgetSlug);
    }
    return null;
  };

  if (toolArgs.action === "list") {
    const widgets = stateStore.getDeviceWidgets(args.attachedDeviceId);
    return {
      ok: true,
      deviceId: args.attachedDeviceId,
      deviceName: args.attachedDeviceName,
      count: widgets.length,
      widgets: widgets.map((widget) => ({
        id: widget.id,
        slug: widget.slug,
        name: widget.name,
        description: widget.description,
        status: widget.status,
        revision: widget.revision,
        capabilities: widget.capabilities,
        updatedAt: widget.updatedAt,
      })),
    };
  }

  if (toolArgs.action === "get") {
    const widget = resolveWidget(toolArgs.widget_id, toolArgs.widget_slug);
    if (!widget) {
      return { ok: false, error: "Existing widget not found for this device." };
    }
    return {
      ok: true,
      deviceId: args.attachedDeviceId,
      deviceName: args.attachedDeviceName,
      widget,
      runtimeState: stateStore.getDeviceWidgetRuntimeState(widget.id)?.stateJson ?? {},
      recentOperationRuns: stateStore.getDeviceWidgetOperationRuns(widget.id, 15),
    };
  }

  if (toolArgs.action === "generate") {
    const widget = resolveWidget(toolArgs.widget_id, toolArgs.widget_slug);
    const generated = await generateAndStoreDeviceWidget({
      deviceId: args.attachedDeviceId,
      prompt: toolArgs.prompt,
      provider: args.provider,
      model: args.model,
      actor: "steward",
      targetWidgetId: widget?.id,
      targetWidgetSlug: widget ? undefined : toolArgs.widget_slug,
      verificationMode: args.verificationMode,
    });
    await stateStore.addAction({
      actor: "steward",
      kind: "config",
      message: `${generated.updatedExisting ? "Updated" : "Created"} widget ${generated.widget.name} for ${args.attachedDeviceName}`,
      context: {
        deviceId: args.attachedDeviceId,
        widgetId: generated.widget.id,
        widgetSlug: generated.widget.slug,
        updatedExisting: generated.updatedExisting,
        viaTool: "steward_manage_widget",
      },
    });
    return {
      ok: true,
      deviceId: args.attachedDeviceId,
      deviceName: args.attachedDeviceName,
      updatedExisting: generated.updatedExisting,
      summary: generated.summary,
      warnings: generated.warnings,
      widget: generated.widget,
    };
  }

  return { ok: false, error: `Unsupported widget action: ${String((toolArgs as { action?: unknown }).action)}` };
}

function buildDirectWidgetResponse(output: unknown, fallbackSummary: string): string {
  if (!isRecord(output)) {
    return fallbackSummary;
  }

  const widgetRecord = isRecord(output.widget) ? output.widget : null;
  const widgetName = widgetRecord && typeof widgetRecord.name === "string"
    ? widgetRecord.name.trim()
    : "";
  const summary = typeof output.summary === "string" ? output.summary.trim() : "";
  const warnings = Array.isArray(output.warnings)
    ? output.warnings.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];

  if (widgetName && summary) {
    return `${fallbackSummary}. ${summary}${warnings.length > 0 ? ` ${warnings.join(" ")}` : ""}`;
  }
  if (widgetName) {
    return `${fallbackSummary}${warnings.length > 0 ? `. ${warnings.join(" ")}` : ""}`;
  }
  if (summary) {
    return `${summary}${warnings.length > 0 ? ` ${warnings.join(" ")}` : ""}`;
  }
  if (warnings.length > 0) {
    return `${fallbackSummary}. ${warnings.join(" ")}`;
  }
  return fallbackSummary;
}

function isPromptTooLongError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /prompt is too long|context length|maximum context|too many tokens/i.test(message);
}

function summarizeToolCatalogEntry(toolName: string, toolValue: unknown): { name: string; description: string } {
  const rawDescription = Reflect.get(toolValue as object, "description");
  const description = typeof rawDescription === "string" && rawDescription.trim().length > 0
    ? clampText(rawDescription.trim(), 220)
    : humanizeToolName(toolName);
  return {
    name: toolName,
    description,
  };
}

function fallbackToolNamesForTurn(args: {
  toolCatalog: Array<{ name: string; description: string }>;
  attachedDevice: Device | null;
}): string[] {
  const available = new Set(args.toolCatalog.map((entry) => entry.name));
  const preferred = args.attachedDevice
    ? [
      "steward_shell_read",
      "steward_http_contract_audit",
      "steward_open_web_session",
      "steward_browser_browse",
      "steward_execute_web_flow",
      "steward_list_web_flows",
      "steward_web_research",
      "steward_query_network",
      "steward_device_identity",
      "steward_manage_device",
      "steward_manage_credentials",
      "steward_list_contract",
    ]
    : [
      "steward_query_network",
      "steward_web_research",
      "steward_device_identity",
      "steward_list_adapters",
      "steward_manage_device",
      "steward_manage_credentials",
    ];
  return preferred.filter((name) => available.has(name)).slice(0, CHAT_MAX_ACTIVE_TOOLS);
}

async function shortlistToolsForTurn(args: {
  model: Awaited<ReturnType<typeof buildLanguageModel>>;
  input: string;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  attachedDevice: Device | null;
  toolCatalog: Array<{ name: string; description: string }>;
}): Promise<string[]> {
  if (args.toolCatalog.length <= CHAT_MAX_ACTIVE_TOOLS) {
    return args.toolCatalog.map((entry) => entry.name);
  }

  const historyLines = args.history
    .slice(-6)
    .map((message) => `${message.role}: ${clampText(message.content, 240)}`);
  const toolLines = args.toolCatalog
    .map((entry) => `- ${entry.name}: ${entry.description}`);

  try {
    const result = await generateObject({
      model: args.model,
      schema: ToolShortlistSchema,
      prompt: [
        "Choose the smallest set of Steward tools needed for the current turn.",
        `Return at most ${CHAT_MAX_ACTIVE_TOOLS} tool names.`,
        "Prefer direct device evidence over browser or web research when the question is about the currently installed software version.",
        "Only include widget, automation, adapter-authoring, onboarding, local-tool, or remote-desktop tools when the user explicitly needs them.",
        args.attachedDevice
          ? `Attached device: ${args.attachedDevice.name} (${args.attachedDevice.ip}) type=${args.attachedDevice.type} status=${args.attachedDevice.status}`
          : "No attached device.",
        `Current user turn: ${args.input}`,
        historyLines.length > 0 ? "Recent history:" : "",
        ...historyLines,
        "Available tools:",
        ...toolLines,
      ].filter((line) => line.length > 0).join("\n"),
    });

    const available = new Set(args.toolCatalog.map((entry) => entry.name));
    const selected = result.object.selectedToolNames
      .filter((name, index, array) => available.has(name) && array.indexOf(name) === index)
      .slice(0, CHAT_MAX_ACTIVE_TOOLS);
    if (selected.length > 0) {
      return selected;
    }
  } catch {
    // Fall through to a compact deterministic core set.
  }

  return fallbackToolNamesForTurn({
    toolCatalog: args.toolCatalog,
    attachedDevice: args.attachedDevice,
  });
}

function filterToolsForTurn(
  tools: Awaited<ReturnType<typeof buildAdapterSkillTools>>,
  selectedToolNames: string[],
): Awaited<ReturnType<typeof buildAdapterSkillTools>> {
  if (selectedToolNames.length === 0) {
    return tools;
  }

  const selected = new Set(selectedToolNames);
  const filtered = Object.fromEntries(
    Object.entries(tools).filter(([toolName]) => selected.has(toolName)),
  );

  return Object.keys(filtered).length > 0 ? filtered : tools;
}

function extractOnboardingMutation(
  output: Record<string, unknown>,
  toolName?: string,
): ChatToolOnboardingMutation | undefined {
  if (output.ok === false) {
    return undefined;
  }

  if ((toolName ?? "") !== "steward_manage_onboarding") {
    return undefined;
  }

  const deviceId = typeof output.deviceId === "string" ? output.deviceId : undefined;
  const action = typeof output.action === "string" ? output.action.trim().toLowerCase() : "";
  if (!deviceId || action !== "show_contract_review") {
    return undefined;
  }

  return {
    action: "show_contract_review",
    deviceId,
  };
}

function hasOnboardingContractReviewMutation(
  toolEvents: ChatToolEvent[] | undefined,
  deviceId: string,
): boolean {
  return (toolEvents ?? []).some((event) => (
    event.status === "completed"
    && event.onboardingMutation?.action === "show_contract_review"
    && event.onboardingMutation.deviceId === deviceId
  ));
}

async function saveOnboardingSynthesis(deviceId: string, synthesis: OnboardingSynthesis): Promise<void> {
  const run = stateStore.getLatestAdoptionRun(deviceId);
  if (!run) {
    return;
  }

  stateStore.upsertAdoptionRun({
    ...run,
    profileJson: {
      ...run.profileJson,
      onboardingSynthesis: synthesis,
    },
    summary: synthesis.summary,
    updatedAt: new Date().toISOString(),
  });
}

async function maybeSeedOnboardingContractReview(args: {
  device: Device | null | undefined;
  sessionId?: string;
  toolEvents?: ChatToolEvent[];
}): Promise<void> {
  const { device, sessionId, toolEvents } = args;
  if (!device || !sessionId || !hasOnboardingContractReviewMutation(toolEvents, device.id)) {
    return;
  }

  const snapshot = await getDeviceAdoptionSnapshot(device.id);
  if (snapshot.draft && hasDraftProposalContent(snapshot.draft)) {
    return;
  }

  const synthesis = await synthesizeOnboardingModel(device, sessionId);
  const draftSeed = buildDraftSeedFromSynthesis(synthesis);
  if (!hasDraftProposalContent(draftSeed)) {
    return;
  }

  await saveOnboardingSynthesis(device.id, synthesis);
  await updateDeviceOnboardingDraft({
    deviceId: device.id,
    summary: draftSeed.summary,
    workloads: draftSeed.workloads,
    assurances: draftSeed.assurances,
    nextActions: draftSeed.nextActions,
    actor: "steward",
  });
}

function inferToolKind(toolName: string, inputPreview?: string, outputPreview?: string): ChatToolEventKind {
  const combined = `${toolName}\n${inputPreview ?? ""}\n${outputPreview ?? ""}`.toLowerCase();
  if (/remote[_-]?desktop|steward_remote_desktop|\brdp\b|\bvnc\b/.test(combined)) {
    return "desktop";
  }
  if (/shell|terminal|nmap|curl|ssh|shasum|ping|traceroute/.test(combined)) {
    return "terminal";
  }
  if (/probe|fingerprint|router|http|mqtt|favicon|browser|packet/.test(combined)) {
    return "probe";
  }
  return "tool";
}

function upsertToolEvent(
  toolEvents: ChatToolEvent[],
  toolEventIndex: Map<string, number>,
  patch: ChatToolEvent,
): ChatToolEvent {
  const existingIndex = toolEventIndex.get(patch.id);
  if (existingIndex === undefined) {
    toolEventIndex.set(patch.id, toolEvents.length);
    toolEvents.push(patch);
    return patch;
  }

  const merged = {
    ...toolEvents[existingIndex],
    ...patch,
    anchorOffset: patch.anchorOffset ?? toolEvents[existingIndex].anchorOffset,
  };
  toolEvents[existingIndex] = merged;
  return merged;
}

function buildToolOnlyFallback(toolEvents: ChatToolEvent[]): string {
  const lines = toolEvents.map((event) => {
    const status = event.status === "failed" ? "failed" : event.status === "running" ? "running" : "completed";
    const summary = event.error ?? event.summary ?? "No summary returned.";
    return `- ${event.label}: ${status}. ${summary}`;
  });

  return [
    "The tool run finished, but the model did not return a final narrative summary.",
    "",
    ...lines,
  ].join("\n");
}

function ndjsonStreamFromEvents(events: Array<Record<string, unknown>>): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) {
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch (error) {
          if (!isStreamClosureError(error)) {
            throw error;
          }
          return;
        }
      }
      try {
        controller.close();
      } catch (error) {
        if (!isStreamClosureError(error)) {
          throw error;
        }
      }
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    },
  });
}

function validateAttachedDeviceChatReadiness(deviceId: string): { ok: true } | { ok: false; reason: string } {
  const device = stateStore.getDeviceById(deviceId);
  if (!device) {
    return { ok: false, reason: "Attached device no longer exists. Pick a valid device and retry." };
  }

  const adoptionStatus = getDeviceAdoptionStatus(device);
  if (adoptionStatus !== "adopted") {
    return { ok: false, reason: `Adopt ${device.name} before using device-attached chat actions.` };
  }

  const run = stateStore.getLatestAdoptionRun(device.id);
  if (!run || run.status !== "completed") {
    return {
      ok: false,
      reason: `Finish onboarding for ${device.name} first so Steward has a committed responsibility contract, adapter selection, and access plan.`,
    };
  }

  return { ok: true };
}

function persistEarlySessionError(args: {
  deliveryId?: string;
  sessionId?: string;
  provider: LLMProvider;
  input: string;
  error: string;
  suppressUserMessage?: boolean;
}): boolean {
  if (!args.sessionId) {
    return true;
  }

  const createdAt = new Date().toISOString();
  if (!args.suppressUserMessage) {
    const saved = stateStore.addChatMessage({
      id: randomUUID(),
      sessionId: args.sessionId,
      role: "user",
      content: args.input,
      metadata: { deliveryId: args.deliveryId },
      error: false,
      createdAt,
    });
    if (!saved) return false;
  }

  stateStore.addChatMessage({
    id: randomUUID(),
    sessionId: args.sessionId,
    role: "assistant",
    content: args.error,
    provider: args.provider,
    error: true,
    createdAt,
  });
  return true;
}

function persistDirectAssistantResponse(args: {
  sessionId?: string;
  provider: LLMProvider;
  text: string;
  error?: boolean;
  metadata?: ChatMessageMetadata;
}): void {
  if (!args.sessionId) {
    return;
  }
  stateStore.addChatMessage({
    id: randomUUID(),
    sessionId: args.sessionId,
    role: "assistant",
    content: args.text,
    provider: args.provider,
    error: args.error === true,
    createdAt: new Date().toISOString(),
    ...(args.metadata ? { metadata: args.metadata } : {}),
  });
}

export async function POST(request: NextRequest) {
  const auth = getAuthContext(request);
  if (!auth.authorized) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const payload = schema.safeParse(await request.json());
  if (!payload.success) {
    return NextResponse.json({ error: payload.error.flatten() }, { status: 400 });
  }

  const access = chatAccess(request);
  if (!access || access.principal !== artifactPrincipal(auth)) {
    return NextResponse.json({ error: "Authorization changed" }, { status: 403 });
  }
  const sessionId = payload.data.sessionId;
  const session = sessionId ? stateStore.getChatSessionById(sessionId, access) : null;
  if (sessionId && !session) return NextResponse.json({ error: "Session not found" }, { status: 404 });
  const provider = (payload.data.provider ?? (await getDefaultProvider())) as LLMProvider;
  const missionScopedDeviceId = session?.missionId ? missionRepository.getPrimaryDeviceId(session.missionId) : undefined;
  const attachedDeviceId = session?.deviceId ?? missionScopedDeviceId;
  const attachedDevice = attachedDeviceId ? stateStore.getDeviceById(attachedDeviceId) : null;
  const onboardingSession = isOnboardingSession(session);
  if (payload.data.deliveryId && (!sessionId || payload.data.suppressUserMessage)) {
    return NextResponse.json({ error: "Delivery IDs require a recorded user turn" }, { status: 400 });
  }
  const duplicate = () => NextResponse.json({ error: "Message already recorded" }, { status: 409 });
  if (chatAccess(request)?.principal !== access.principal) {
    return NextResponse.json({ error: "Authorization changed" }, { status: 403 });
  }

  if (attachedDeviceId && !onboardingSession) {
    const readiness = validateAttachedDeviceChatReadiness(attachedDeviceId);
    if (!readiness.ok) {
      const saved = persistEarlySessionError({
        deliveryId: payload.data.deliveryId,
        sessionId,
        provider,
        input: payload.data.input,
        error: readiness.reason,
        suppressUserMessage: payload.data.suppressUserMessage,
      });
      if (!saved) return duplicate();
      if (payload.data.stream) {
        return ndjsonStreamFromEvents([
          { type: "start", provider },
          { type: "error", error: readiness.reason, provider },
        ]);
      }
      return NextResponse.json({ error: readiness.reason }, { status: 409 });
    }
  }

  // Persist the user message if we have a session
  if (sessionId && !payload.data.suppressUserMessage) {
    const saved = stateStore.addChatMessage({
      id: randomUUID(),
      sessionId,
      role: "user",
      content: payload.data.input,
      metadata: { deliveryId: payload.data.deliveryId },
      error: false,
      createdAt: new Date().toISOString(),
    });
    if (!saved) return duplicate();
  }

  try {
    const persistedHistory = sessionId ? stateStore.getChatMessages(sessionId) : [];
    const historyExcludingCurrent = sessionId && !payload.data.suppressUserMessage
      ? persistedHistory.slice(0, -1)
      : persistedHistory;
    const directDeviceAction = attachedDevice && !onboardingSession
      ? await tryHandleDeviceChatAction({
        input: payload.data.input,
        provider,
        model: payload.data.model,
        attachedDevice,
        history: historyExcludingCurrent,
        sessionId,
      })
      : { handled: false };

    if (directDeviceAction.handled && typeof directDeviceAction.response === "string") {
      persistDirectAssistantResponse({
        sessionId,
        provider,
        text: directDeviceAction.response,
        error: directDeviceAction.error,
        metadata: directDeviceAction.chatMessageMetadata,
      });

      if (attachedDevice) {
        await maybeUpdateOperatorNotes({
          device: attachedDevice,
          provider,
          model: payload.data.model,
          userInput: payload.data.input,
          assistantOutput: directDeviceAction.response,
          sessionId,
          onboarding: onboardingSession,
          toolEvents: [],
        });
      }

      if (payload.data.stream) {
        return ndjsonStreamFromEvents([
          { type: "start", provider },
          { type: "text-delta", text: directDeviceAction.response },
          {
            type: "finish",
            provider,
            text: directDeviceAction.response,
            metadata: directDeviceAction.chatMessageMetadata,
          },
        ]);
      }

      return NextResponse.json({
        provider,
        text: directDeviceAction.response,
        metadata: directDeviceAction.chatMessageMetadata,
      });
    }
    const widgetRoutePlan = attachedDevice
      ? await planWidgetRoute({
        provider,
        model: payload.data.model,
        attachedDevice,
        history: historyExcludingCurrent,
        userInput: payload.data.input,
      })
      : null;

    if (widgetRoutePlan?.route === "widget" && attachedDevice) {
      const startedAt = new Date().toISOString();
      const toolEventId = `direct-widget-${randomUUID()}`;
      const inputPreview = previewValue({
        ...widgetRoutePlan.toolArgs,
        device_id: attachedDevice.id,
      }, 700);

      try {
        const output = await executePlannedWidgetAction({
          plan: widgetRoutePlan,
            attachedDeviceId: attachedDevice.id,
            attachedDeviceName: attachedDevice.name,
            provider,
            model: payload.data.model,
            verificationMode: onboardingSession ? "warn-on-connectivity" : "strict",
          });

        const execution = summarizeToolExecution(output, "steward_manage_widget", undefined, widgetRoutePlan.toolArgs);
        const widgetMutation = isRecord(output)
          ? extractWidgetMutation(output, "steward_manage_widget", widgetRoutePlan.toolArgs)
          : undefined;
        const toolEvent: ChatToolEvent = {
          id: toolEventId,
          toolName: "steward_manage_widget",
          label: "Manage Widget",
          kind: "tool",
          status: execution.status,
          startedAt,
          finishedAt: new Date().toISOString(),
          inputPreview,
          summary: execution.summary,
          outputPreview: execution.outputPreview,
          error: execution.status === "failed" ? execution.summary : undefined,
          widgetMutation,
        };

        const assistantText = execution.status === "failed" ? execution.summary
          : buildDirectWidgetResponse(output, execution.summary);
        const metadata: ChatMessageMetadata = { toolEvents: [toolEvent] };

        if (sessionId) {
          stateStore.addChatMessage({
            id: randomUUID(),
            sessionId,
            role: "assistant",
            content: assistantText,
            provider: "steward-widget",
            error: execution.status === "failed",
            createdAt: new Date().toISOString(),
            metadata,
          });
        }

        if (attachedDevice) {
          await maybeUpdateOperatorNotes({
            device: attachedDevice,
            provider,
            model: payload.data.model,
            userInput: payload.data.input,
            assistantOutput: assistantText,
            sessionId,
            onboarding: onboardingSession,
            toolEvents: [toolEvent],
          });
        }

        if (payload.data.stream) {
          return ndjsonStreamFromEvents([
            { type: "start", provider: "steward-widget" },
            {
              type: "tool-event",
              event: {
                ...toolEvent,
                status: "running",
                finishedAt: undefined,
                summary: "Running live...",
                outputPreview: undefined,
                error: undefined,
              },
            },
            { type: "tool-event", event: toolEvent },
            {
              type: "finish",
              provider: "steward-widget",
              text: assistantText,
              reasoning: `[tool] steward_manage_widget: ${execution.summary}\n`,
              metadata,
            },
          ]);
        }

        if (execution.status === "failed") {
          return NextResponse.json({
            provider: "steward-widget",
            error: assistantText,
            metadata,
          }, { status: 500 });
        }

        return NextResponse.json({
          provider: "steward-widget",
          response: assistantText,
          metadata,
        });
      } catch (widgetError) {
        const friendlyMessage = normalizeChatError(widgetError, provider);
        const failedToolEvent: ChatToolEvent = {
          id: toolEventId,
          toolName: "steward_manage_widget",
          label: "Manage Widget",
          kind: "tool",
          status: "failed",
          startedAt,
          finishedAt: new Date().toISOString(),
          inputPreview,
          summary: friendlyMessage,
          error: friendlyMessage,
        };
        const metadata: ChatMessageMetadata = { toolEvents: [failedToolEvent] };

        if (sessionId) {
          stateStore.addChatMessage({
            id: randomUUID(),
            sessionId,
            role: "assistant",
            content: friendlyMessage,
            provider: "steward-widget",
            error: true,
            createdAt: new Date().toISOString(),
            metadata,
          });
        }

        if (payload.data.stream) {
          return ndjsonStreamFromEvents([
            { type: "start", provider: "steward-widget" },
            { type: "tool-event", event: failedToolEvent },
            { type: "error", error: friendlyMessage, provider: "steward-widget" },
          ]);
        }

        return NextResponse.json({ error: friendlyMessage, metadata }, { status: 500 });
      }
    }

    const context = await buildAssistantContext();
    const model = await buildLanguageModel(provider, payload.data.model);
    const repairToolCall = createToolCallRepair({ model });
    const operatorNotes = attachedDevice
      && typeof attachedDevice.metadata.notes === "object"
      && attachedDevice.metadata.notes !== null
      && typeof (attachedDevice.metadata.notes as Record<string, unknown>).operatorContext === "string"
      ? String((attachedDevice.metadata.notes as Record<string, unknown>).operatorContext)
      : "";
    const structuredMemory = attachedDevice
      && typeof attachedDevice.metadata.notes === "object"
      && attachedDevice.metadata.notes !== null
      && typeof (attachedDevice.metadata.notes as Record<string, unknown>).structuredContext === "object"
      && (attachedDevice.metadata.notes as Record<string, unknown>).structuredContext !== null
      ? JSON.stringify((attachedDevice.metadata.notes as Record<string, unknown>).structuredContext)
      : "";
    const contractSummary = attachedDevice && !onboardingSession
      ? summarizeDeviceContractForPrompt(attachedDevice.id)
      : "";
    const missionPromptContext = buildMissionPromptContext(session?.missionId);
    const systemPrompt = onboardingSession && attachedDevice
      ? await buildOnboardingSystemPrompt(attachedDevice)
      : attachedDevice
        ? `${buildStewardSystemPrompt(context)}\n\nAttached conversation device:\n- ${attachedDevice.name} (${attachedDevice.ip}) id=${attachedDevice.id} type=${attachedDevice.type} status=${attachedDevice.status}${operatorNotes.trim().length > 0 ? `\n- Operator notes: ${operatorNotes}` : ""}${structuredMemory.trim().length > 0 ? `\n- Structured memory: ${structuredMemory}` : ""}${contractSummary.trim().length > 0 ? `\n${contractSummary}` : ""}${missionPromptContext.trim().length > 0 ? `\n\n${missionPromptContext}` : ""}\nPrioritize this device when the user's question is ambiguous.`
        : missionPromptContext.trim().length > 0
          ? `${buildStewardSystemPrompt(context)}\n\n${missionPromptContext}`
          : buildStewardSystemPrompt(context);

    // Build conversation history from DB for multi-turn context
    const messages: Array<{ role: "user" | "assistant"; content: string }> = [];
    if (historyExcludingCurrent.length > 0) {
      const relevant = historyExcludingCurrent.slice(-20);
      for (const msg of relevant) {
        if (!msg.error && msg.content.trim().length > 0) {
          messages.push({ role: msg.role, content: msg.content });
        }
      }
    }
    // Add the current user message
    messages.push({ role: "user", content: payload.data.input });

    const allTools = await buildAdapterSkillTools({
      chatAccess: access,
      attachedDeviceId: attachedDevice?.id,
      allowPreOnboardingExecution: onboardingSession,
      includeWidgetManagementTool: Boolean(attachedDevice),
      widgetVerificationMode: onboardingSession ? "warn-on-connectivity" : "strict",
      provider,
      model: payload.data.model,
    });
    const toolCatalog = Object.entries(allTools).map(([toolName, toolValue]) => summarizeToolCatalogEntry(toolName, toolValue));
    const selectedToolNames = onboardingSession
      ? toolCatalog.map((entry) => entry.name)
      : await shortlistToolsForTurn({
        model,
        input: payload.data.input,
        history: messages,
        attachedDevice: attachedDevice ?? null,
        toolCatalog,
      });
    const tools = filterToolsForTurn(allTools, selectedToolNames);
    const maxOutputTokens = onboardingSession
      ? ONBOARDING_MAX_OUTPUT_TOKENS
      : CHAT_MAX_OUTPUT_TOKENS;

    if (payload.data.stream) {
      const encoder = new TextEncoder();
      let assistantText = "";
      let reasoningText = "";
      let explicitlyCanceled = false;
      let completed = false;
      const toolEvents: ChatToolEvent[] = [];
      const toolEventIndex = new Map<string, number>();
      const currentToolEvent = (id: string): ChatToolEvent | undefined => {
        const index = toolEventIndex.get(id);
        return index === undefined ? undefined : toolEvents[index];
      };
      const streamAbortController = new AbortController();
      streamAbortController.signal.addEventListener("abort", () => {
        explicitlyCanceled = true;
      });
      if (sessionId) {
        registerActiveChatStream(sessionId, streamAbortController);
      }

      let streamClosed = false;
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
      let resolveControllerReady: (() => void) | null = null;
      const controllerReady = new Promise<void>((resolve) => {
        resolveControllerReady = resolve;
      });

      const send = (event: Record<string, unknown>) => {
        if (streamClosed || !streamController) {
          return;
        }

        try {
          streamController.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch (error) {
          if (isStreamClosureError(error)) {
            streamClosed = true;
            return;
          }
          throw error;
        }
      };

      const close = () => {
        if (streamClosed) {
          return;
        }

        streamClosed = true;
        if (!streamController) {
          return;
        }
        try {
          streamController.close();
        } catch (error) {
          if (!isStreamClosureError(error)) {
            throw error;
          }
        }
      };

      const appendAssistantText = (text: string) => {
        if (text.length === 0) {
          return;
        }
        assistantText += text;
        send({ type: "text-delta", text });
      };

      const emitToolEvent = (event: ChatToolEvent) => {
        send({ type: "tool-event", event });
      };

      const persistInterruptedAssistant = () => {
        if (completed) {
          return;
        }
        completed = true;
        const interruptedText = assistantText.trim().length > 0
          ? assistantText
          : toolEvents.length > 0
            ? buildToolOnlyFallback(toolEvents)
            : "";

        if (sessionId && interruptedText.trim().length > 0) {
          const metadata: ChatMessageMetadata = toolEvents.length > 0
            ? { toolEvents, interrupted: true }
            : { interrupted: true };
          stateStore.addChatMessage({
            id: randomUUID(),
            sessionId,
            role: "assistant",
            content: interruptedText,
            provider,
            error: false,
            createdAt: new Date().toISOString(),
            metadata,
          });
        }
      };

      const persistFriendlyError = (rawError: unknown) => {
        if (completed || explicitlyCanceled) {
          return;
        }
        completed = true;
        const interrupted = assistantText.trim().length > 0 || toolEvents.length > 0;
        const friendlyMessage = interrupted
          ? "The provider stopped before the reply finished. Check the saved turn and any actions before retrying."
          : normalizeChatError(rawError, provider);

        if (toolEvents.length > 0 && isPromptTooLongError(rawError)) {
          const fallback = `${buildToolOnlyFallback(toolEvents)}\n\nI hit Steward's prompt budget while summarizing the tool results. Ask a narrower follow-up like 'summarize the backup status from the last run' and I'll continue from the existing evidence.`;
          if (sessionId) {
            stateStore.addChatMessage({
              id: randomUUID(),
              sessionId,
              role: "assistant",
              content: fallback,
              provider,
              error: false,
              createdAt: new Date().toISOString(),
              metadata: { toolEvents, interrupted: true },
            });
          }
          send({ type: "text-delta", text: fallback });
          send({ type: "finish", provider, text: fallback, reasoning: reasoningText, metadata: { toolEvents, interrupted: true } });
          return;
        }

        if (sessionId) {
          const metadata: ChatMessageMetadata | undefined = interrupted
            ? { toolEvents, interrupted: true }
            : undefined;
          stateStore.addChatMessage({
            id: randomUUID(),
            sessionId,
            role: "assistant",
            content: friendlyMessage,
            provider,
            error: true,
            createdAt: new Date().toISOString(),
            metadata,
          });
        }

        send({ type: "error", error: friendlyMessage, provider });
      };

      const result = streamText({
        model,
        system: systemPrompt,
        messages,
        tools,
        stopWhen: stepCountIs(CHAT_MAX_STEPS),
        temperature: 0.2,
        maxOutputTokens,
        abortSignal: streamAbortController.signal,
        experimental_repairToolCall: repairToolCall,
        onAbort() {
          explicitlyCanceled = true;
          persistInterruptedAssistant();
        },
        onChunk({ chunk }) {
          if (chunk.type === "text-delta") {
            appendAssistantText(chunk.text);
            return;
          }

          if (chunk.type === "reasoning-delta") {
            reasoningText += chunk.text;
            send({ type: "reasoning-delta", text: chunk.text });
            return;
          }

          if (chunk.type === "tool-input-start") {
            const current = currentToolEvent(chunk.id);
            const label = current?.label
              ?? (typeof chunk.title === "string" && chunk.title.trim().length > 0
                ? chunk.title.trim()
                : humanizeToolName(chunk.toolName));
            const event = upsertToolEvent(toolEvents, toolEventIndex, {
              id: chunk.id,
              toolName: current?.toolName ?? chunk.toolName,
              label,
              kind: current?.kind ?? inferToolKind(chunk.toolName),
              status: current?.status ?? "running",
              startedAt: current?.startedAt ?? new Date().toISOString(),
              anchorOffset: current?.anchorOffset ?? assistantText.length,
              summary: "Running live...",
            });
            emitToolEvent(event);
            return;
          }

          if (chunk.type === "tool-input-delta") {
            const current = currentToolEvent(chunk.id);
            const inputPreview = clampText(`${current?.inputPreview ?? ""}${chunk.delta}`, 700);
            const event = upsertToolEvent(toolEvents, toolEventIndex, {
              id: chunk.id,
              toolName: current?.toolName ?? "tool",
              label: current?.label ?? "Tool",
              kind: current?.kind ?? "tool",
              status: current?.status ?? "running",
              startedAt: current?.startedAt ?? new Date().toISOString(),
              anchorOffset: current?.anchorOffset ?? assistantText.length,
              inputPreview,
              summary: current?.summary ?? "Preparing tool input...",
            });
            emitToolEvent(event);
            return;
          }

          if (chunk.type === "tool-call") {
            const inputPreview = previewValue(chunk.input, 700);
            const current = currentToolEvent(chunk.toolCallId);
            const label = current?.label
              ?? (typeof chunk.title === "string" && chunk.title.trim().length > 0
                ? chunk.title.trim()
                : humanizeToolName(chunk.toolName));
            const event = upsertToolEvent(toolEvents, toolEventIndex, {
              id: chunk.toolCallId,
              toolName: chunk.toolName,
              label,
              kind: current?.kind ?? inferToolKind(chunk.toolName, inputPreview),
              status: current?.status ?? "running",
              startedAt: current?.startedAt ?? new Date().toISOString(),
              anchorOffset: current?.anchorOffset ?? assistantText.length,
              inputPreview,
              summary: "Tool input ready.",
            });
            emitToolEvent(event);
            const line = `[tool] ${chunk.toolName} called\n`;
            reasoningText += line;
            send({ type: "reasoning-delta", text: line });
            return;
          }

          if (chunk.type === "tool-result") {
            const execution = summarizeToolExecution(chunk.output, chunk.toolName, { sessionId, principal: artifactPrincipal(auth) }, chunk.input);
            const widgetMutation = isRecord(chunk.output)
              ? extractWidgetMutation(chunk.output, chunk.toolName, chunk.input)
              : undefined;
            const onboardingMutation = isRecord(chunk.output)
              ? extractOnboardingMutation(chunk.output, chunk.toolName)
              : undefined;
            const inputPreview = previewValue(chunk.input, 700);
            const current = currentToolEvent(chunk.toolCallId);
            const label = current?.label
              ?? (typeof chunk.title === "string" && chunk.title.trim().length > 0
                ? chunk.title.trim()
                : humanizeToolName(chunk.toolName));
            const event = upsertToolEvent(toolEvents, toolEventIndex, {
              id: chunk.toolCallId,
              toolName: chunk.toolName,
              label,
              kind: current?.kind ?? inferToolKind(chunk.toolName, inputPreview, execution.outputPreview),
              status: execution.status,
              startedAt: current?.startedAt ?? new Date().toISOString(),
              finishedAt: new Date().toISOString(),
              anchorOffset: current?.anchorOffset ?? assistantText.length,
              inputPreview: current?.inputPreview ?? inputPreview,
              summary: execution.summary,
              outputPreview: execution.outputPreview,
              error: execution.status === "failed" ? execution.summary : undefined,
              widgetMutation,
              onboardingMutation,
            });
            emitToolEvent(event);
            const line = `[tool] ${chunk.toolName}: ${execution.summary}\n`;
            reasoningText += line;
            send({ type: "reasoning-delta", text: line });
          }
        },
        async onFinish(event) {
          if (completed || explicitlyCanceled) {
            return;
          }

          if (event.finishReason === "error") {
            persistFriendlyError(new Error("Provider stream failed"));
            return;
          }
          let finalText = reconcileStreamedAssistantText(assistantText, event.text);
          const finalReasoning = event.reasoningText ?? reasoningText;

          if (finalText.trim().length === 0) {
            if (toolEvents.length === 0) {
              throw new Error("No output generated. Check the stream for errors.");
            }
            finalText = buildToolOnlyFallback(toolEvents);
            send({ type: "text-delta", text: finalText });
          }

          const autoContinued = await autoContinueIfTruncated({
            model,
            systemPrompt,
            messages,
            tools,
            maxOutputTokens,
            response: event.response,
            initialText: finalText,
            initialFinishReason: event.finishReason,
            abortSignal: streamAbortController.signal,
          });

          if (completed || explicitlyCanceled) return;
          const mergedAutoContinuedText = reconcileStreamedAssistantText(finalText, autoContinued.text);
          if (mergedAutoContinuedText !== finalText) {
            const extra = appendedAssistantDelta(finalText, mergedAutoContinuedText);
            if (extra.trim().length > 0) {
              send({ type: "text-delta", text: extra });
            }
            finalText = mergedAutoContinuedText;
          }

          if (autoContinued.truncated) {
            const continuationHint = "\n\n_Output truncated by response length. Ask 'continue' and I will pick up exactly where I left off._";
            finalText += continuationHint;
            send({ type: "text-delta", text: continuationHint });
          }

          assistantText = finalText;
          reasoningText = finalReasoning;
          completed = true;

          if (sessionId) {
            const metadata: ChatMessageMetadata | undefined = toolEvents.length > 0
              ? { toolEvents }
              : undefined;
            stateStore.addChatMessage({
              id: randomUUID(),
              sessionId,
              role: "assistant",
              content: finalText,
              provider,
              error: false,
              createdAt: new Date().toISOString(),
              metadata,
            });
          }

          await maybeSeedOnboardingContractReview({
            device: attachedDevice,
            sessionId,
            toolEvents,
          }).catch(() => undefined);

          await stateStore.addAction({
            actor: "user",
            kind: "diagnose",
            message: `Conversational query handled by ${provider}`,
            context: {
              provider,
              model: payload.data.model,
              sessionId,
            },
          });

          if (attachedDevice) {
            await maybeUpdateOperatorNotes({
              device: attachedDevice,
              provider,
              model: payload.data.model,
              userInput: payload.data.input,
              assistantOutput: finalText,
              sessionId,
              onboarding: onboardingSession,
              toolEvents,
            });
          }

          send({
            type: "finish",
            provider,
            text: finalText,
            reasoning: finalReasoning,
            metadata: toolEvents.length > 0 ? { toolEvents } : undefined,
            usage: event.totalUsage,
          });
        },
        onError(error) {
          persistFriendlyError(error);
        },
      });

      void (async () => {
        await controllerReady;
        send({ type: "start", provider });
        try {
          await result.consumeStream({
            onError(error) {
              persistFriendlyError(error);
            },
          });
        } catch (error) {
          persistFriendlyError(error);
        } finally {
          if (sessionId) {
            releaseActiveChatStream(sessionId, streamAbortController);
          }
          close();
        }
      })();

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          resolveControllerReady?.();
        },
        cancel() {
          // Client disconnects should not cancel the model run; they only close
          // the response socket. Explicit stops go through /api/chat/cancel.
          streamClosed = true;
        },
      });

      return new Response(stream, {
        headers: {
          "content-type": "application/x-ndjson; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
        },
      });
    }

    const result = await generateText({
      model,
      system: systemPrompt,
      messages,
      tools,
      stopWhen: stepCountIs(CHAT_MAX_STEPS),
      temperature: 0.2,
      maxOutputTokens,
      abortSignal: request.signal,
      experimental_repairToolCall: repairToolCall,
    });

    const nonStreamFinishReason = await Promise.resolve(
      (result as { finishReason?: unknown }).finishReason,
    );

    const autoContinued = await autoContinueIfTruncated({
      model,
      systemPrompt,
      messages,
      tools,
      maxOutputTokens,
      response: result.response,
      initialText: result.text,
      initialFinishReason: nonStreamFinishReason,
      abortSignal: request.signal,
    });

    if (request.signal.aborted) {
      return new Response(null, { status: 204 });
    }

    const finalText = autoContinued.truncated
      ? `${autoContinued.text}\n\n_Output truncated by response length. Ask 'continue' and I will pick up exactly where I left off._`
      : autoContinued.text;

    if (finalText.trim().length === 0) {
      throw new Error("No output generated. Check the stream for errors.");
    }

    // Persist the assistant response
    if (sessionId) {
      stateStore.addChatMessage({
        id: randomUUID(),
        sessionId,
        role: "assistant",
        content: finalText,
        provider,
        error: false,
        createdAt: new Date().toISOString(),
      });
    }

    await maybeSeedOnboardingContractReview({
      device: attachedDevice,
      sessionId,
      toolEvents: undefined,
    }).catch(() => undefined);

    await stateStore.addAction({
      actor: "user",
      kind: "diagnose",
      message: `Conversational query handled by ${provider}`,
      context: {
        provider,
        model: payload.data.model,
        sessionId,
      },
    });

    if (attachedDevice) {
      await maybeUpdateOperatorNotes({
        device: attachedDevice,
        provider,
        model: payload.data.model,
        userInput: payload.data.input,
        assistantOutput: finalText,
        sessionId,
        onboarding: onboardingSession,
        toolEvents: undefined,
      });
    }

    return NextResponse.json({
      provider,
      response: finalText,
      usage: result.usage,
    });
  } catch (error) {
    if (request.signal.aborted || isAbortError(error)) {
      return new Response(null, { status: 204 });
    }

    const friendlyMessage = normalizeChatError(error, provider);

    // Persist the friendly error message to the session
    if (sessionId) {
      stateStore.addChatMessage({
        id: randomUUID(),
        sessionId,
        role: "assistant",
        content: friendlyMessage,
        provider,
        error: true,
        createdAt: new Date().toISOString(),
      });
    }

    return NextResponse.json({ error: friendlyMessage }, { status: 500 });
  }
}
