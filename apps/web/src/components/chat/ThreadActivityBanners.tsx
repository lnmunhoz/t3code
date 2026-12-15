import type {
  EnvironmentId,
  OrchestrationV2BackgroundProgress,
  OrchestrationV2BackgroundTaskProgress,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderGoal,
  OrchestrationV2ProviderSession,
  ProviderDriverKind,
  ThreadId,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell, ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  sideThreadOpenIntentOf,
  type SideThreadOpenIntent,
} from "@t3tools/client-runtime/side-thread";
import {
  compactBackgroundWorkLabels,
  presentPendingBackgroundWork,
  presentProviderGoal,
  providerGoalControls,
  type RunStopPresentation,
} from "@t3tools/client-runtime/state/thread-execution";
import { childThreadInputsTitle } from "@t3tools/client-runtime/state/threads";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import * as DateTime from "effect/DateTime";
import { mSource, msg, T, Var, useGT } from "gt-react";
import {
  CircleDashedIcon,
  CircleStopIcon,
  GitBranchIcon,
  MessageCircleIcon,
  ShieldQuestionIcon,
  TargetIcon,
  TerminalIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { Fragment } from "react";
import type { MessageResolver } from "~/i18n/messages";
import { tickLiveDuration } from "~/lib/tickTextContent";
import { isMacPlatform } from "~/lib/utils";
import { BackgroundSubagentRows, type BackgroundSubagentRow } from "./BackgroundSubagentRows";
import { BackgroundWorkDetails } from "./BackgroundWorkDetails";
import { UserExclamationIcon } from "../UserExclamationIcon";
import { Button, InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import type { ThreadNowItem } from "./ThreadNow";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function extensionStatusBannerItem(
  statuses: NonNullable<OrchestrationV2ProviderSession["extensionStatuses"]>,
): ComposerBannerStackItem | null {
  if (statuses.length === 0) return null;
  return {
    id: "pi-extension-status",
    variant: "default",
    icon: <span>▸</span>,
    title: <output>{`Pi · ${statuses.map((status) => status.text).join(" · ")}`}</output>,
  };
}

/** Subagents and side chats waiting on the user, unless the parent is itself waiting on them. */
export function childInputNowItem(
  input: {
    readonly childThreadInputs: ReadonlyArray<EnvironmentThreadShell>;
    readonly parentAwaitingUser: boolean;
    // A task delegated to a linked environment lives there, not where the parent runs.
    readonly onOpenThread: (
      threadId: ThreadId,
      environmentId: EnvironmentId,
      intent?: SideThreadOpenIntent,
    ) => void;
  },
  resolve: MessageResolver = mSource,
): (ThreadNowItem & { readonly waitingLabel: string }) | null {
  const { childThreadInputs, onOpenThread } = input;
  const first = childThreadInputs[0];
  if (!first || input.parentAwaitingUser) return null;
  return {
    id: `child-input:${first.id}`,
    // The only line at the end of the timeline that needs you gets the info color.
    icon: first.hasPendingApprovals ? (
      <ShieldQuestionIcon className="text-info-foreground" />
    ) : (
      <MessageCircleIcon className="text-info-foreground" />
    ),
    title: childThreadInputsTitle(childThreadInputs, resolve),
    waitingLabel: childThreadInputs.every((child) => child.lineage.sideChat === true)
      ? resolve(msg("Side chat waiting"))
      : resolve(msg("Subagent waiting")),
    description: childThreadInputs.map((child, index) => (
      <Fragment key={child.id}>
        {index > 0 ? " " : null}
        <span className="whitespace-nowrap">
          <InlineButton
            tone="muted"
            onClick={(event) =>
              onOpenThread(
                child.id,
                child.environmentId,
                sideThreadOpenIntentOf(event, isMacPlatform(navigator.platform)),
              )
            }
          >
            {child.title}
          </InlineButton>
          {index < childThreadInputs.length - 1 ? "," : null}
        </span>
      </Fragment>
    )),
    actions: (
      <InlineButton
        onClick={(event) =>
          onOpenThread(
            first.id,
            first.environmentId,
            sideThreadOpenIntentOf(event, isMacPlatform(navigator.platform)),
          )
        }
      >
        {first.hasPendingApprovals ? <T>Open approval</T> : <T>Open question</T>}
      </InlineButton>
    ),
  };
}

/** The thread's goal, for the end of the timeline. */
export function goalNowItem(
  input: {
    readonly threadId: ThreadId;
    readonly goal: OrchestrationV2ProviderGoal;
    /** The driver of the thread's provider; it decides which controls the server accepts. */
    readonly driver: ProviderDriverKind | null;
    readonly isWorking: boolean;
    readonly onSendCommand: (text: string, failureMessage: string) => Promise<void>;
  },
  resolve: MessageResolver = mSource,
): ThreadNowItem {
  const { isWorking, onSendCommand } = input;
  const presentation = presentProviderGoal(input.goal, isWorking, resolve);
  const controls = providerGoalControls({
    goal: input.goal,
    driver: input.driver,
    busy: isWorking,
  });
  return {
    id: `goal:${input.threadId}`,
    icon: <TargetIcon />,
    title: (
      <Popover>
        <PopoverTrigger openOnHover render={<InlineButton />}>
          {presentation.title}
          {presentation.usage === null ? null : ` · ${presentation.usage}`}
        </PopoverTrigger>
        <PopoverPopup
          side="top"
          width="md"
          padding="compact"
          aria-label={resolve(msg("Goal objective"))}
        >
          <p className="whitespace-pre-wrap wrap-anywhere text-sm">{presentation.objective}</p>
        </PopoverPopup>
      </Popover>
    ),
    description: presentation.objective,
    actions: controls.canClear ? (
      <>
        {controls.canResume ? (
          <>
            <InlineButton
              onClick={() =>
                void onSendCommand("/goal resume", resolve(msg("Failed to resume goal.")))
              }
            >
              <T context="verb, resumes the goal">Resume</T>
            </InlineButton>
            <span aria-hidden>·</span>
          </>
        ) : null}
        <InlineButton
          tone="muted"
          onClick={() => void onSendCommand("/goal clear", resolve(msg("Failed to clear goal.")))}
        >
          <T context="verb, clears the goal">Clear</T>
        </InlineButton>
      </>
    ) : undefined,
  };
}

/** A Stop the provider has not finished; Force stop once it stops answering. */
export function runStopNowItem(input: {
  readonly resolve: MessageResolver;
  readonly threadId: ThreadId;
  readonly stop: RunStopPresentation;
  readonly canForceStop: boolean;
  readonly forceStopping: boolean;
  readonly onForceStop: () => void;
}): ThreadNowItem {
  const unresponsive = input.stop.state === "unresponsive";
  const requestedAtMs = Date.parse(input.stop.requestedAt);
  return {
    id: `run-stop:${input.threadId}`,
    icon: unresponsive ? (
      <TriangleAlertIcon className="text-warning-foreground" />
    ) : (
      <CircleStopIcon />
    ),
    title: unresponsive ? (
      <T>Agent not responding to Stop</T>
    ) : (
      <T context="run status">Stopping</T>
    ),
    description: unresponsive ? (
      <T>It may be short on memory. Force stop kills its processes.</T>
    ) : undefined,
    actions: (
      <>
        <span ref={tickLiveDuration(requestedAtMs, input.resolve)} className="tabular-nums" />
        {unresponsive && input.canForceStop ? (
          <InlineButton disabled={input.forceStopping} onClick={input.onForceStop}>
            {input.forceStopping ? <T>Force stopping...</T> : <T>Force stop</T>}
          </InlineButton>
        ) : null}
      </>
    ),
  };
}

const progressCount = new Intl.NumberFormat();

/** "Unit tests 412 / 1,484" from a command's `::progress::` line. */
function backgroundProgressText(progress: OrchestrationV2BackgroundTaskProgress): string {
  const counts =
    progress.done === undefined || progress.total === undefined
      ? undefined
      : `${progressCount.format(progress.done)} / ${progressCount.format(progress.total)}`;
  return [progress.label, counts].filter(Boolean).join(" ");
}

function BackgroundProgressBar({
  progress,
}: {
  readonly progress: OrchestrationV2BackgroundTaskProgress & { readonly total: number };
}) {
  const gt = useGT();
  const done = Math.min(progress.done ?? 0, progress.total);
  return (
    <span
      role="progressbar"
      aria-label={progress.label ?? gt`Progress`}
      aria-valuemin={0}
      aria-valuemax={progress.total}
      aria-valuenow={done}
      className="relative h-1 w-12 shrink-0 self-center overflow-hidden rounded-full bg-muted-foreground/15"
    >
      <span
        className="absolute inset-0 origin-left rounded-full bg-muted-foreground/55 transition-transform duration-300 ease-out motion-reduce:transition-none"
        style={{ transform: `scaleX(${done / progress.total})` }}
      />
    </span>
  );
}

/**
 * Background commands and subagents, for the end of the timeline. Work only the user can finish
 * gets its own line, so it never hides among dev servers and watchers.
 */
export function backgroundWorkNowItems(
  input: BackgroundWorkNowInput,
  resolve: MessageResolver = mSource,
): { readonly userAction: ThreadNowItem | null; readonly background: ThreadNowItem | null } {
  const forUser = input.tasks.filter((task) => task.needsUserAction === true);
  const background = input.tasks.filter((task) => task.needsUserAction !== true);
  return {
    // One Stop interrupts the whole run, so it goes on one line only.
    userAction: backgroundWorkNowItem(
      { ...input, tasks: forUser, showStop: background.length === 0 },
      true,
      resolve,
    ),
    background: backgroundWorkNowItem(
      { ...input, tasks: background, showStop: true },
      false,
      resolve,
    ),
  };
}

interface BackgroundWorkNowInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  /** Commands' own `::progress::` lines, by task. */
  readonly progress: OrchestrationV2BackgroundProgress;
  readonly turnItems: ThreadStructure["turnItems"];
  readonly stopDisabled: boolean;
  readonly stopping: boolean;
  readonly onStop: () => Promise<void>;
  readonly onOpenThread: (
    threadId: ThreadId,
    environmentId?: EnvironmentId,
    intent?: SideThreadOpenIntent,
  ) => void;
}

function backgroundWorkNowItem(
  input: BackgroundWorkNowInput & { readonly showStop: boolean },
  forUser: boolean,
  resolve: MessageResolver,
): ThreadNowItem | null {
  const { onOpenThread } = input;
  const presentation = presentPendingBackgroundWork(input.tasks, resolve);
  if (presentation === null) return null;
  const progressByTaskId = new Map(input.progress.map((progress) => [progress.taskId, progress]));
  const rows = presentation.items.map((task) => {
    const pending = input.tasks.find((candidate) => candidate.taskId === task.taskId);
    const itemKey = pending?.nativeItemId ?? task.taskId;
    // Same key derivePendingBackgroundWork gives turn-item tasks; subagent items carry progress.
    const item = input.turnItems.findLast((candidate) =>
      pending?.itemId === undefined
        ? (candidate.nativeItemRef?.nativeId || candidate.id) === itemKey
        : candidate.id === pending.itemId,
    );
    const subagent = item?.type === "subagent" ? item : undefined;
    const progress = progressByTaskId.get(task.taskId);
    return {
      task,
      // Fork: a subagent gets its own row under the background line. One on a linked machine
      // opens from Details instead, which can reach that machine.
      subagentRow:
        !forUser && task.kind === "subagent" && !subagent?.remoteChild
          ? ({
              taskId: task.taskId,
              title: task.label,
              childThreadId: task.childThreadId ?? subagent?.childThreadId ?? null,
              driver: subagent?.driver,
              providerInstanceId:
                (pending?.kind === "subagent" ? pending.providerInstanceId : undefined) ??
                subagent?.providerInstanceId,
              origin: subagent?.origin ?? "provider_native",
              startedAt: item?.startedAt ? DateTime.formatIso(item.startedAt) : null,
              progress: subagent?.progress?.trim() || null,
            } satisfies BackgroundSubagentRow)
          : null,
      taskId: task.taskId,
      kind: task.kind,
      label:
        item?.type === "command_execution" && commandDisplayText(item.input) === task.label ? (
          <span className="font-mono in-data-[slot=popover-popup]:whitespace-pre-wrap">
            {task.label}
          </span>
        ) : task.label.includes("\n") ? (
          <span className="in-data-[slot=popover-popup]:whitespace-pre-wrap">{task.label}</span>
        ) : (
          task.label
        ),
      activity:
        subagent?.progress?.replace(/\s+/gu, " ").trim() ||
        (progress ? backgroundProgressText(progress) : null),
      progress,
      startedAtMs: item?.startedAt ? DateTime.toEpochMillis(item.startedAt) : null,
      updatedAtMs: subagent ? DateTime.toEpochMillis(subagent.updatedAt) : 0,
    };
  });
  const isCommand = (row: (typeof rows)[number]) => row.task.kind !== "subagent";
  // Subagents get a row each under the line, so the line describes only the other work.
  const subagentRows = rows.flatMap((row) => (row.subagentRow ? [row.subagentRow] : []));
  const lineRows = rows.filter((row) => row.subagentRow === null);
  const [only] = lineRows.length === 1 ? lineRows : [];
  const newest = lineRows
    .filter((row) => row.activity)
    .toSorted((left, right) => right.updatedAtMs - left.updatedAtMs)[0];
  const startedAtMs = rows.length === 1 ? (only?.startedAtMs ?? null) : null;
  const counted = (only ? [only] : lineRows)
    .map((row) => row.progress)
    .find((progress) => progress?.total !== undefined);
  return {
    id: `${forUser ? "user-action" : "background-work"}:${input.threadId}`,
    icon: forUser ? (
      <UserExclamationIcon className="text-info-foreground" />
    ) : rows.every(isCommand) ? (
      <TerminalIcon />
    ) : (
      <CircleDashedIcon />
    ),
    title: forUser ? (
      <T>Waiting on you</T>
    ) : subagentRows.length > 0 && rows.length === 1 ? (
      // The row names a lone subagent, so the line only says what the thread is doing.
      resolve(presentation.waiting ? msg("Waiting on a subagent") : msg("Running a subagent"))
    ) : subagentRows.length > 0 ? (
      presentation.title
    ) : only && typeof only.label !== "string" && only.task.label !== only.task.kind ? (
      <>
        {presentation.waiting ? (
          <T>
            Waiting · <Var>{only.label}</Var>
          </T>
        ) : (
          <T>
            Running · <Var>{only.label}</Var>
          </T>
        )}
      </>
    ) : (
      presentation.title
    ),
    description: forUser ? (
      compactBackgroundWorkLabels(rows, resolve).map((row, index) => (
        <Fragment key={row.taskId}>
          {index > 0 ? ", " : null}
          {row.label}
        </Fragment>
      ))
    ) : only ? (
      // Fixed-width digits keep the bar beside the count from shifting as it climbs.
      only.progress ? (
        <span className="tabular-nums">{only.activity}</span>
      ) : (
        only.activity
      )
    ) : newest ? (
      <>
        {newest.label}: {newest.activity}
      </>
    ) : lineRows.length > 0 ? (
      compactBackgroundWorkLabels(lineRows, resolve).map((row, index) => (
        <Fragment key={row.taskId}>
          {index > 0 ? ", " : null}
          {row.label}
        </Fragment>
      ))
    ) : undefined,
    body:
      subagentRows.length > 0 ? (
        <BackgroundSubagentRows
          environmentId={input.environmentId}
          rows={subagentRows}
          onOpenThread={(threadId, intent) => onOpenThread(threadId, undefined, intent)}
        />
      ) : undefined,
    actions: (
      <>
        {counted?.total === undefined ? null : (
          <BackgroundProgressBar progress={{ ...counted, total: counted.total }} />
        )}
        {startedAtMs === null ? null : (
          <span ref={tickLiveDuration(startedAtMs, resolve)} className="tabular-nums" />
        )}
        {/* For subagents alone the rows already show everything the dialog would. */}
        {lineRows.length > 0 ? (
          <BackgroundWorkDetails
            environmentId={input.environmentId}
            threadId={input.threadId}
            tasks={input.tasks}
            turnItems={input.turnItems}
            onOpenThread={onOpenThread}
            lineLabel={forUser ? undefined : only?.task.label}
          />
        ) : null}
        {input.showStop ? (
          <InlineButton disabled={input.stopDisabled} onClick={() => void input.onStop()}>
            {input.stopping ? (
              <T>Stopping...</T>
            ) : (
              <T context="verb, stops background work">Stop</T>
            )}
          </InlineButton>
        ) : null}
      </>
    ),
  };
}

/** The local checkout moved off the branch this thread last ran on. */
export function branchMismatchBannerItem(
  input: {
    readonly mismatchKey: string;
    readonly mismatch: { readonly threadBranch: string; readonly currentBranch: string };
    readonly restoreDisabled: boolean;
    readonly restoring: boolean;
    readonly onRestore: () => void;
    readonly onDismiss: () => void;
  },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  const { mismatch } = input;
  const branchTooltip = (
    <SharedTooltipTrigger
      render={
        <code className="min-w-0 truncate font-medium text-foreground">
          {mismatch.threadBranch}
        </code>
      }
      label={
        <>
          <T>
            This thread last ran on <Var>{mismatch.threadBranch}</Var>. Sending will continue on{" "}
            <Var>{mismatch.currentBranch}</Var>.
          </T>
        </>
      }
    />
  );
  return {
    id: `branch-mismatch:${input.mismatchKey}`,
    variant: "info",
    icon: <GitBranchIcon />,
    title: (
      <span className="flex min-w-0 items-baseline gap-1.5">
        <T>
          <span className="shrink-0 font-normal text-muted-foreground">Branch changed from</span>
          <Var>{branchTooltip}</Var>
        </T>
      </span>
    ),
    actions: (
      <Button size="xs" variant="ghost" disabled={input.restoreDisabled} onClick={input.onRestore}>
        {input.restoring ? <T>Restoring...</T> : <T>Restore branch</T>}
      </Button>
    ),
    dismissLabel: resolve(msg("Dismiss branch change notice")),
    onDismiss: input.onDismiss,
  };
}
