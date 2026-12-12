import { z } from "zod";
import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { SuperagentSnapshotSchema } from "./model";
import { ChatTabsSchema } from "./chat-tabs";
import { WeixinStatusSchema } from "./weixin";
import { FileKindSchema, FilePreviewSchema, MAX_STAT_PATHS } from "./file-preview";
import { PiPermissionModesSchema } from "./pi-modes";
import { WorkerQuestionAnswerSchema } from "./worker-questions";

const OkSchema = z.object({ ok: z.boolean(), error: z.string().nullish() });

export const InferenceModelSchema = z.object({
  id: z.string().min(1).max(200),
  effort: z.object({
    supported_levels: z.array(z.string().min(1).max(120)).max(32),
    default_level: z.string().min(1).max(120).optional(),
  }).optional(),
});
export type InferenceModel = z.infer<typeof InferenceModelSchema>;

export const superagentInferenceModelsRpc = defineRpc({
  name: "superagent.inference_models",
  input: z.object({ baseUrl: z.string().trim().min(1).max(1000), apiKey: z.string().trim().max(8192) }),
  output: z.object({ models: z.array(InferenceModelSchema) }),
});

export const superagentRetryImDeliveryRpc = defineRpc({
  name: "superagent.retry_im_delivery",
  input: z.object({ deliveryId: z.string() }),
  output: OkSchema,
});

export const superagentDispatchRpc = defineRpc({
  name: "superagent.dispatch",
  input: z.object({
    title: z.string().max(200).optional(),
    task: z.string().min(1).max(16000),
    threadId: z.string().optional(),
    sender: z.string().max(120).optional(),
    context: z.boolean().optional(),
    replyToAgentId: z.string().optional(),
  }),
  output: z.object({
    threadId: z.string(),
    triggerId: z.string(),
    directDelivered: z.boolean(),
    note: z.string().nullish(),
  }),
});

export const superagentStateRpc = defineRpc({
  name: "superagent.state",
  input: z.object({
    includeClosed: z.boolean().optional(),
    threadId: z.string().optional(),
    omitRecords: z.boolean().optional(),
  }),
  output: SuperagentSnapshotSchema,
});

export const superagentResendTriggerRpc = defineRpc({
  name: "superagent.resend_trigger",
  input: z.object({ threadId: z.string().min(1), triggerId: z.string().min(1) }).strict(),
  output: superagentDispatchRpc.output,
});

export const superagentStateEventsSubscription = defineSubscription({
  name: "superagent.state_events",
  input: z.object({ attempt: z.number().int().nonnegative().optional() }),
  event: z.object({ revision: z.string() }),
});

export const superagentForceEvalRpc = defineRpc({ name: "superagent.force_eval", input: z.object({ threadId: z.string() }), output: OkSchema });
export const superagentCancelTicketRpc = defineRpc({ name: "superagent.cancel_ticket", input: z.object({ ticketId: z.string() }), output: OkSchema });
export const superagentRetryTicketRpc = defineRpc({ name: "superagent.retry_ticket", input: z.object({ ticketId: z.string() }), output: OkSchema });
export const superagentCloseThreadRpc = defineRpc({ name: "superagent.close_thread", input: z.object({ threadId: z.string() }), output: OkSchema });
export const superagentUnsubscribeRpc = defineRpc({ name: "superagent.unsubscribe", input: z.object({ threadId: z.string(), ticketId: z.string() }), output: OkSchema });
export const superagentSetLocaleRpc = defineRpc({ name: "superagent.set_locale", input: z.object({ locale: z.string().max(64) }), output: OkSchema });
export const superagentSaveChatTabsRpc = defineRpc({ name: "superagent.save_chat_tabs", input: ChatTabsSchema, output: OkSchema });

const WorkerRequestTarget = z.object({ threadId: z.string().min(1), ticketId: z.string().min(1), agentId: z.string().min(1), requestId: z.string().min(1) });
export const superagentRespondToPermissionRpc = defineRpc({
  name: "superagent.respond_to_permission",
  input: z.union([
    WorkerRequestTarget.extend({ behavior: z.enum(["allow", "deny"]) }).strict(),
    WorkerRequestTarget.extend({ behavior: z.literal("answer"), answers: z.array(WorkerQuestionAnswerSchema).min(1) }).strict(),
  ]),
  output: OkSchema,
});

export const superagentReadFileRpc = defineRpc({
  name: "superagent.read_file",
  input: z.object({ path: z.string().min(1).max(4096) }),
  output: FilePreviewSchema,
});

export const superagentStatFilesRpc = defineRpc({
  name: "superagent.stat_files",
  input: z.object({ paths: z.array(z.string().min(1).max(4096)).max(MAX_STAT_PATHS) }),
  output: z.object({ kinds: z.record(z.string(), FileKindSchema) }),
});

export const superagentPiModesRpc = defineRpc({
  name: "superagent.pi_modes",
  input: z.object({}),
  output: PiPermissionModesSchema,
});

export const superagentWeixinStatusRpc = defineRpc({
  name: "superagent.weixin_status",
  input: z.object({}),
  output: WeixinStatusSchema,
});

export const superagentWeixinAccountRpc = defineRpc({
  name: "superagent.weixin_account",
  input: z.object({ action: z.enum(["login", "verify", "cancel", "logout"]), code: z.string().max(32).optional() }),
  output: WeixinStatusSchema,
});
