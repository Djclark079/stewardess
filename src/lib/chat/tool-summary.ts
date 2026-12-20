import { maskSecrets, redactPreview } from "@/lib/llm/prompt-firewall";
import { saveChatImage, type ArtifactScope } from "@/lib/chat/artifacts";
import type { ChatToolEvent, ChatToolWidgetMutation } from "@/lib/state/types";

const BROWSER_PREVIEW_MAX_CHARS = 16_000;
const REMOTE_DESKTOP_PREVIEW_MAX_CHARS = 16_000;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function clampText(value: string, maxChars = 1200): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${value.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

export function previewValue(value: unknown, maxChars = 900): string | undefined {
  if (typeof value === "string") {
    const trimmed = maskSecrets(value).trim();
    return trimmed ? clampText(trimmed, maxChars) : undefined;
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }

  if (Array.isArray(value) || isRecord(value)) {
    try {
      const json = JSON.stringify(value, redactPreview, 2);
      return json ? clampText(json, maxChars) : undefined;
    } catch {
      return undefined;
    }
  }

  return undefined;
}

export function extractWidgetMutation(
  output: Record<string, unknown>,
  toolName?: string,
  input?: unknown,
): ChatToolWidgetMutation | undefined {
  if (output.ok !== true || output.success === false || output.error || toolName !== "steward_manage_widget") return;
  const action = isRecord(input) ? input.action : undefined;
  if (output.action !== undefined && output.action !== action) return;

  const deviceId = typeof output.deviceId === "string" ? output.deviceId : undefined;
  if (!deviceId) {
    return undefined;
  }

  const widgetRecord = isRecord(output.widget) ? output.widget : null;
  const widgetId = widgetRecord && typeof widgetRecord.id === "string" ? widgetRecord.id : undefined;
  const widgetSlug = widgetRecord && typeof widgetRecord.slug === "string"
    ? widgetRecord.slug
    : typeof output.deletedWidgetSlug === "string"
      ? output.deletedWidgetSlug
      : undefined;

  if ((action === "save" || action === "generate") && typeof output.updatedExisting === "boolean" && widgetId) {
    return {
      action: output.updatedExisting ? "updated" : "created",
      deviceId,
      widgetId,
      widgetSlug,
    };
  }

  if (action === "delete" && typeof output.deletedWidgetId === "string") {
    return {
      action: "deleted",
      deviceId,
      widgetId: output.deletedWidgetId,
      widgetSlug,
    };
  }

  return undefined;
}

function firstFailedGateMessage(output: Record<string, unknown>): string | undefined {
  const gates = Array.isArray(output.gates) ? output.gates : [];
  for (const gate of gates) {
    if (!isRecord(gate) || gate.passed !== false) {
      continue;
    }
    if (typeof gate.message === "string" && gate.message.trim().length > 0) {
      return gate.message.trim();
    }
  }
  return undefined;
}

function summarizeBrowserOutputPreview(output: Record<string, unknown>, scope?: ArtifactScope): string | undefined {
  const stepResults = Array.isArray(output.stepResults) ? output.stepResults : [];
  const normalizedSteps = stepResults
    .filter(isRecord)
    .slice(0, 40)
    .map((step) => {
      const action = typeof step.action === "string" ? step.action : "step";
      const label = typeof step.label === "string" ? step.label : undefined;
      const ok = typeof step.ok === "boolean" ? step.ok : true;
      const compact: Record<string, unknown> = { action, ok, ...(label ? { label } : {}) };
      if (typeof step.selector === "string") compact.selector = step.selector;
      if (typeof step.url === "string") compact.url = step.url;
      if (typeof step.text === "string") compact.text = previewValue(step.text, 800);
      if (typeof step.result === "string") compact.result = previewValue(step.result, 800);
      if (typeof step.screenshotBase64 === "string" && step.screenshotBase64.length > 0) {
        const persistedPath = saveChatImage(scope, step.screenshotBase64);
        if (persistedPath) {
          compact.path = persistedPath;
        } else {
          compact.screenshotOmitted = true;
        }
      }
      if (typeof step.mimeType === "string") compact.mimeType = step.mimeType;
      return compact;
    });

  const diagnostics = isRecord(output.diagnostics) ? output.diagnostics : undefined;
  const compact: Record<string, unknown> = {
    ok: output.ok === false ? false : true,
    url: typeof output.url === "string" ? output.url : undefined,
    finalUrl: typeof output.finalUrl === "string" ? output.finalUrl : undefined,
    title: typeof output.title === "string" ? output.title : undefined,
    contentPreview: typeof output.contentPreview === "string" ? clampText(output.contentPreview, 2000) : undefined,
    stepsExecuted: typeof output.stepsExecuted === "number" ? output.stepsExecuted : normalizedSteps.length,
    stepResults: normalizedSteps,
    diagnostics: diagnostics
      ? {
        consoleErrors: Array.isArray(diagnostics.consoleErrors) ? diagnostics.consoleErrors.slice(0, 20) : undefined,
        requestFailures: Array.isArray(diagnostics.requestFailures) ? diagnostics.requestFailures.slice(0, 20) : undefined,
        pageErrors: Array.isArray(diagnostics.pageErrors) ? diagnostics.pageErrors.slice(0, 10) : undefined,
      }
      : undefined,
  };

  const stringifyPreview = (value: Record<string, unknown>): string | undefined => {
    try {
      const serialized = JSON.stringify(value, redactPreview);
      return serialized.length <= BROWSER_PREVIEW_MAX_CHARS ? serialized : undefined;
    } catch {
      return undefined;
    }
  };

  const direct = stringifyPreview(compact);
  if (direct) {
    return direct;
  }

  const withoutInlineScreenshots: Record<string, unknown> = {
    ...compact,
    stepResults: normalizedSteps.map((step) => {
      if (typeof step.screenshotBase64 !== "string") {
        return step;
      }
      const bytes = Math.floor((step.screenshotBase64.length * 3) / 4);
      const rest = { ...step };
      delete rest.screenshotBase64;
      return {
        ...rest,
        screenshotOmitted: true,
        screenshotBytesEstimate: bytes,
      };
    }),
  };

  const withoutScreenshots = stringifyPreview(withoutInlineScreenshots);
  if (withoutScreenshots) {
    return withoutScreenshots;
  }

  const minimal: Record<string, unknown> = {
    ok: compact.ok,
    url: compact.url,
    finalUrl: compact.finalUrl,
    title: compact.title,
    stepsExecuted: compact.stepsExecuted,
    stepResults: Array.isArray(withoutInlineScreenshots.stepResults)
      ? (withoutInlineScreenshots.stepResults as unknown[]).slice(0, 12)
      : [],
  };
  return previewValue(minimal, 8_000);
}

function summarizeRemoteDesktopOutputPreview(output: Record<string, unknown>, scope?: ArtifactScope): string | undefined {
  const stepResults = Array.isArray(output.stepResults) ? output.stepResults : [];
  const normalizedSteps = stepResults
    .filter(isRecord)
    .slice(0, 40)
    .map((step) => {
      const action = typeof step.action === "string" ? step.action : "step";
      const label = typeof step.label === "string" ? step.label : undefined;
      const ok = typeof step.ok === "boolean" ? step.ok : true;
      const compact: Record<string, unknown> = { action, ok, ...(label ? { label } : {}) };
      if (typeof step.x === "number") compact.x = step.x;
      if (typeof step.y === "number") compact.y = step.y;
      if (typeof step.fromX === "number") compact.fromX = step.fromX;
      if (typeof step.fromY === "number") compact.fromY = step.fromY;
      if (typeof step.toX === "number") compact.toX = step.toX;
      if (typeof step.toY === "number") compact.toY = step.toY;
      if (typeof step.text === "string") compact.text = previewValue(step.text, 800);
      if (typeof step.key === "string") compact.key = step.key;
      if (typeof step.direction === "string") compact.direction = step.direction;
      if (typeof step.amount === "number") compact.amount = step.amount;
      if (typeof step.result === "string") compact.result = previewValue(step.result, 800);
      if (typeof step.screenshotBase64 === "string" && step.screenshotBase64.length > 0) {
        const persistedPath = saveChatImage(scope, step.screenshotBase64);
        if (persistedPath) {
          compact.path = persistedPath;
        } else {
          compact.screenshotOmitted = true;
        }
      }
      if (typeof step.mimeType === "string") compact.mimeType = step.mimeType;
      return compact;
    });

  const latestFrame = typeof output.screenshotBase64 === "string" && output.screenshotBase64.length > 0
    ? (() => {
      const mimeType = typeof output.mimeType === "string" ? output.mimeType : "image/png";
      const persistedPath = saveChatImage(scope, output.screenshotBase64);
      return persistedPath
        ? { latestFramePath: persistedPath, latestFrameMimeType: mimeType }
        : { screenshotOmitted: true };
    })()
    : undefined;

  const compact: Record<string, unknown> = {
    ok: output.ok === false ? false : true,
    sessionId: typeof output.sessionId === "string" ? output.sessionId : undefined,
    deviceId: typeof output.deviceId === "string" ? output.deviceId : undefined,
    deviceName: typeof output.deviceName === "string" ? output.deviceName : undefined,
    protocol: typeof output.protocol === "string" ? output.protocol : undefined,
    stepsExecuted: typeof output.stepsExecuted === "number" ? output.stepsExecuted : normalizedSteps.length,
    stepResults: normalizedSteps,
    ...(latestFrame ?? {}),
  };

  const stringifyPreview = (value: Record<string, unknown>): string | undefined => {
    try {
      const serialized = JSON.stringify(value, redactPreview);
      return serialized.length <= REMOTE_DESKTOP_PREVIEW_MAX_CHARS ? serialized : undefined;
    } catch {
      return undefined;
    }
  };

  const direct = stringifyPreview(compact);
  if (direct) {
    return direct;
  }

  const withoutInlineScreenshots: Record<string, unknown> = {
    ...compact,
    stepResults: normalizedSteps.map((step) => {
      if (typeof step.screenshotBase64 !== "string") {
        return step;
      }
      const bytes = Math.floor((step.screenshotBase64.length * 3) / 4);
      const rest = { ...step };
      delete rest.screenshotBase64;
      return {
        ...rest,
        screenshotOmitted: true,
        screenshotBytesEstimate: bytes,
      };
    }),
  };

  const withoutScreenshots = stringifyPreview(withoutInlineScreenshots);
  if (withoutScreenshots) {
    return withoutScreenshots;
  }

  const minimal: Record<string, unknown> = {
    ok: compact.ok,
    deviceName: compact.deviceName,
    protocol: compact.protocol,
    stepsExecuted: compact.stepsExecuted,
    stepResults: Array.isArray(withoutInlineScreenshots.stepResults)
      ? (withoutInlineScreenshots.stepResults as unknown[]).slice(0, 12)
      : [],
  };
  return previewValue(minimal, 8_000);
}

function failureSummary(output: Record<string, unknown>, toolName?: string): string | undefined {
  const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
  const error = text(output.error) || (isRecord(output.error) ? text(output.error.message) : "");
  if (!error && output.ok !== false && output.success !== false) return;
  const details = [error, text(output.reason), firstFailedGateMessage(output), text(output.message),
    text(output.summary), text(output.output)];
  const detail = details.find(value => value && !/^(?:error|failed|failure|tool execution failed|request failed)[.!]?$/i.test(value));
  if (detail) return clampText(maskSecrets(detail), 1200);
  switch (toolName) {
    case "steward_manage_device": return "Device settings update failed.";
    case "steward_browser_browse": return "Browser flow failed.";
    case "steward_remote_desktop": return "Remote desktop flow failed.";
    case "steward_query_network": return "Network query failed.";
    case "steward_control_widget": return "Widget control query failed.";
    case "steward_manage_widget": return "Widget operation failed.";
    case "steward_manage_onboarding": return "Onboarding action failed.";
    case "steward_get_adapter_package": return "Failed to load adapter package.";
    default: return "Tool execution failed.";
  }
}

export function summarizeToolExecution(output: unknown, toolName?: string, scope?: ArtifactScope, input?: unknown) {
  const result = formatToolExecution(output, toolName, scope, input);
  return { ...result, summary: clampText(maskSecrets(result.summary), 1200) };
}

function formatToolExecution(output: unknown, toolName?: string, scope?: ArtifactScope, input?: unknown): {
  status: ChatToolEvent["status"];
  summary: string;
  outputPreview?: string;
} {
  if (isRecord(output)) {
    const failure = failureSummary(output, toolName);
    if (failure) {
      const outputPreview = toolName === "steward_browser_browse" ? summarizeBrowserOutputPreview(output, scope)
        : toolName === "steward_remote_desktop" ? summarizeRemoteDesktopOutputPreview(output, scope)
        : previewValue(output, 1200);
      return { status: "failed", summary: failure, outputPreview };
    }

    if (toolName === "steward_manage_device") {
      const changedFields = Array.isArray(output.changedFields)
        ? output.changedFields.filter((value): value is string => typeof value === "string")
        : [];
      const explicitSummary = typeof output.summary === "string" ? output.summary.trim() : "";

      if (changedFields.length === 0) {
        return {
          status: "completed",
          summary: explicitSummary || "No device settings changes were needed.",
          outputPreview: previewValue(output, 1200),
        };
      }

      const deviceName = typeof output.deviceName === "string" ? output.deviceName.trim() : "device";
      return {
        status: "completed",
        summary: `Updated ${deviceName}: ${changedFields.join(", ")}.`,
        outputPreview: previewValue(output, 1200),
      };
    }

    if (toolName === "steward_browser_browse") {
      const browserPreview = summarizeBrowserOutputPreview(output, scope);
      const summaryParts: string[] = [];
      if (typeof output.title === "string" && output.title.trim().length > 0) {
        summaryParts.push(output.title.trim());
      }
      if (typeof output.stepsExecuted === "number") {
        summaryParts.push(`${output.stepsExecuted} step${output.stepsExecuted === 1 ? "" : "s"}`);
      }
      return {
        status: "completed",
        summary: summaryParts.join(" | ") || "Browser flow completed.",
        outputPreview: browserPreview,
      };
    }

    if (toolName === "steward_remote_desktop") {
      const remotePreview = summarizeRemoteDesktopOutputPreview(output, scope);
      const summaryParts: string[] = [];
      if (typeof output.deviceName === "string" && output.deviceName.trim().length > 0) {
        summaryParts.push(output.deviceName.trim());
      }
      if (typeof output.protocol === "string" && output.protocol.trim().length > 0) {
        summaryParts.push(output.protocol.trim().toUpperCase());
      }
      if (typeof output.stepsExecuted === "number") {
        summaryParts.push(`${output.stepsExecuted} step${output.stepsExecuted === 1 ? "" : "s"}`);
      }
      return {
        status: "completed",
        summary: summaryParts.join(" | ") || "Remote desktop flow completed.",
        outputPreview: remotePreview,
      };
    }

    if (toolName === "steward_query_network") {

      const action = typeof output.action === "string" ? output.action : "inventory";
      const explicitSummary = typeof output.summary === "string" ? output.summary.trim() : "";
      if (explicitSummary.length > 0) {
        return {
          status: "completed",
          summary: explicitSummary,
          outputPreview: previewValue(output, 1200),
        };
      }

      if (action === "device_summary") {
        const targetDevice = isRecord(output.targetDevice) ? output.targetDevice : null;
        const deviceName = targetDevice && typeof targetDevice.name === "string" ? targetDevice.name.trim() : "device";
        return {
          status: "completed",
          summary: `Loaded network summary for ${deviceName}.`,
          outputPreview: previewValue(output, 1200),
        };
      }

      if (action === "dependencies") {
        const targetDevice = isRecord(output.targetDevice) ? output.targetDevice : null;
        const deviceName = targetDevice && typeof targetDevice.name === "string" ? targetDevice.name.trim() : "device";
        const dependentCount = typeof output.dependentCount === "number"
          ? output.dependentCount
          : Array.isArray(output.dependentDevices)
            ? output.dependentDevices.length
            : 0;
        return {
          status: "completed",
          summary: `Found ${dependentCount} dependent device${dependentCount === 1 ? "" : "s"} for ${deviceName}.`,
          outputPreview: previewValue(output, 1200),
        };
      }

      if (action === "recent_changes") {
        const count = typeof output.count === "number"
          ? output.count
          : Array.isArray(output.changes)
            ? output.changes.length
            : 0;
        const hours = typeof output.hours === "number" ? output.hours : 24;
        return {
          status: "completed",
          summary: `Listed ${count} graph change${count === 1 ? "" : "s"} from the last ${hours} hour${hours === 1 ? "" : "s"}.`,
          outputPreview: previewValue(output, 1200),
        };
      }

      const count = typeof output.matchedDeviceCount === "number"
        ? output.matchedDeviceCount
        : Array.isArray(output.devices)
          ? output.devices.length
          : 0;
      return {
        status: "completed",
        summary: `Matched ${count} network device${count === 1 ? "" : "s"}.`,
        outputPreview: previewValue(output, 1200),
      };
    }

    if (toolName === "steward_control_widget") {

      const explicitSummary = typeof output.summary === "string" ? output.summary.trim() : "";
      if (explicitSummary.length > 0) {
        return {
          status: "completed",
          summary: explicitSummary,
          outputPreview: previewValue(output, 1200),
        };
      }

      const widgetRecord = isRecord(output.widget) ? output.widget : null;
      const widgetName = widgetRecord && typeof widgetRecord.name === "string"
        ? widgetRecord.name.trim()
        : "";
      if (widgetName && Array.isArray(output.controls)) {
        const controlCount = output.controls.length;
        return {
          status: "completed",
          summary: `Loaded ${controlCount} control${controlCount === 1 ? "" : "s"} from ${widgetName}.`,
          outputPreview: previewValue(output, 1200),
        };
      }

      const widgetCount = typeof output.widgetCount === "number"
        ? output.widgetCount
        : Array.isArray(output.savedWidgets)
          ? output.savedWidgets.length
          : Array.isArray(output.widgets)
            ? output.widgets.length
            : 0;
      const controllableWidgetCount = typeof output.controllableWidgetCount === "number"
        ? output.controllableWidgetCount
        : Array.isArray(output.widgets)
          ? output.widgets.length
          : 0;
      if (
        typeof output.widgetCount === "number"
        || typeof output.controllableWidgetCount === "number"
        || Array.isArray(output.savedWidgets)
        || Array.isArray(output.widgets)
      ) {
        const summary = widgetCount === 0
          ? "No saved widgets were found."
          : controllableWidgetCount === widgetCount
            ? `Found ${widgetCount} saved widget${widgetCount === 1 ? "" : "s"} with callable controls.`
            : `Found ${widgetCount} saved widget${widgetCount === 1 ? "" : "s"}; ${controllableWidgetCount} expose callable controls.`;
        return {
          status: "completed",
          summary,
          outputPreview: previewValue(output, 1200),
        };
      }
    }

    if (toolName === "steward_manage_onboarding") {
      const explicitSummary = typeof output.summary === "string" ? output.summary.trim() : "";

      const action = typeof output.action === "string" ? output.action.trim().toLowerCase() : "";
      if (action === "show_contract_review") {
        return {
          status: "completed",
          summary: explicitSummary || "Opened onboarding contract review.",
          outputPreview: previewValue(output, 1200),
        };
      }
    }

    const widgetRecord = isRecord(output.widget) ? output.widget : null;
    const widgetName = widgetRecord && typeof widgetRecord.name === "string"
      ? widgetRecord.name.trim()
      : "";
    if (widgetName) {
      const mutation = extractWidgetMutation(output, toolName, input);
      const verb = mutation?.action === "updated" ? "Updated"
        : mutation?.action === "created" ? "Created" : "Loaded";
      return {
        status: "completed",
        summary: `${verb} widget ${widgetName}`,
        outputPreview: previewValue(output, 1200),
      };
    }

    if (Array.isArray(output.widgets)) {
      return {
        status: "completed",
        summary: `Listed ${output.widgets.length} widget${output.widgets.length === 1 ? "" : "s"}.`,
        outputPreview: previewValue(output, 1200),
      };
    }

    if (extractWidgetMutation(output, toolName, input)?.action === "deleted") {
      const deletedName = typeof output.deletedWidgetSlug === "string" && output.deletedWidgetSlug.trim().length > 0
        ? output.deletedWidgetSlug.trim()
        : output.deletedWidgetId;
      return {
        status: "completed",
        summary: `Deleted widget ${deletedName}`,
        outputPreview: previewValue(output, 1200),
      };
    }

    if (
      toolName === "steward_list_adapters"
      && Array.isArray(output.adapters)
      && typeof output.count === "number"
    ) {
      return {
        status: "completed",
        summary: `Listed ${output.count} adapter${output.count === 1 ? "" : "s"}.`,
        outputPreview: previewValue(output, 1200),
      };
    }

    if (toolName === "steward_get_adapter_package") {
      const adapterName = typeof output.adapterName === "string"
        ? output.adapterName.trim()
        : isRecord(output.adapter) && typeof output.adapter.name === "string"
          ? output.adapter.name.trim()
          : typeof output.adapterId === "string"
            ? output.adapterId
            : "adapter";
      return {
        status: "completed",
        summary: `Loaded adapter package ${adapterName}.`,
        outputPreview: previewValue(output, 1200),
      };
    }

    if (toolName === "steward_create_adapter_package" || toolName === "steward_update_adapter_package") {
      const adapterName = typeof output.adapterName === "string"
        ? output.adapterName.trim()
        : typeof output.adapterId === "string"
          ? output.adapterId
          : "adapter";
      const explicitSummary = typeof output.summary === "string" ? output.summary.trim() : "";
      const verb = toolName === "steward_create_adapter_package" ? "Created" : "Updated";
      return {
        status: "completed",
        summary: explicitSummary || `${verb} adapter ${adapterName}.`,
        outputPreview: previewValue(output, 1200),
      };
    }

    if (toolName === "steward_add_adapter_tool") {
      const adapterName = typeof output.adapterName === "string"
        ? output.adapterName.trim()
        : typeof output.adapterId === "string"
          ? output.adapterId
          : "adapter";
      const skillName = typeof output.skillName === "string"
        ? output.skillName.trim()
        : typeof output.skillId === "string"
          ? output.skillId
          : "tool";
      const explicitSummary = typeof output.summary === "string" ? output.summary.trim() : "";
      const verb = output.replaced === true ? "Updated" : "Added";
      return {
        status: "completed",
        summary: explicitSummary || `${verb} adapter tool ${skillName} on ${adapterName}.`,
        outputPreview: previewValue(output, 1200),
      };
    }

    const explicitSummary = typeof output.summary === "string" ? output.summary.trim() : "";
    const preview = previewValue(
      typeof output.output === "string" || isRecord(output.output) || Array.isArray(output.output)
        ? output.output
        : output.summary ?? output,
      1200,
    );

    if (explicitSummary.length > 0) {
      return {
        status: "completed",
        summary: explicitSummary,
        outputPreview: preview,
      };
    }

    const summaryParts: string[] = [];
    if (typeof output.deviceName === "string" && output.deviceName.trim().length > 0) {
      summaryParts.push(output.deviceName.trim());
    }
    if (typeof output.observations === "number") {
      summaryParts.push(`${output.observations} observation${output.observations === 1 ? "" : "s"}`);
    }
    if (Array.isArray(output.services) && output.services.length > 0) {
      summaryParts.push(`${output.services.length} service${output.services.length === 1 ? "" : "s"}`);
    }

    return {
      status: "completed",
      summary: summaryParts.join(" | ") || "Tool completed.",
      outputPreview: preview,
    };
  }

  if (typeof output === "string" && output.trim().length > 0) {
    return {
      status: "completed",
      summary: "Tool completed.",
      outputPreview: previewValue(output, 1200),
    };
  }

  return {
    status: "completed",
    summary: "Tool completed.",
  };
}
