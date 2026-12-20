import { and, desc, eq, inArray } from "drizzle-orm";
import {
  chatConversations,
  chatEndpointResources,
  chatEndpoints,
} from "@paperclipai/db";
import { buildChatCommunicationGuidance } from "../chat-communication-guidance.js";
import type { DbTransaction } from "../chat-channels/runtime-types.js";

export type SlackTaskThread =
  | "bound"
  | "already_bound"
  | "bound_to_other_task"
  | "not_bound";

export async function bindSlackTaskThread(
  tx: DbTransaction,
  input: {
    endpoint: typeof chatEndpoints.$inferSelect;
    issueId: string;
    channel: string;
    threadTs: string;
  },
): Promise<{ taskThread: SlackTaskThread; conversationId: string | null }> {
  const { endpoint, issueId, channel, threadTs } = input;
  const [resource] = await tx
    .select()
    .from(chatEndpointResources)
    .where(
      and(
        eq(chatEndpointResources.endpointId, endpoint.id),
        eq(chatEndpointResources.type, "channel"),
        eq(chatEndpointResources.providerResourceId, channel),
        eq(chatEndpointResources.enabled, true),
        eq(chatEndpointResources.availability, "available"),
      ),
    );
  if (!resource) return { taskThread: "not_bound", conversationId: null };
  const externalThreadId = `slack:${channel}:${threadTs}`;
  const owner = async () => {
    const [existing] = await tx
      .select({ id: chatConversations.id, issueId: chatConversations.issueId })
      .from(chatConversations)
      .where(
        and(
          eq(chatConversations.endpointId, endpoint.id),
          inArray(chatConversations.externalConversationId, [
            channel,
            `slack:${channel}`,
          ]),
          eq(chatConversations.externalThreadId, externalThreadId),
        ),
      )
      .orderBy(desc(chatConversations.sessionGeneration))
      .limit(1);
    if (!existing) return null;
    return {
      taskThread:
        existing.issueId === issueId
          ? ("already_bound" as const)
          : ("bound_to_other_task" as const),
      conversationId: existing.id,
    };
  };
  const existing = await owner();
  if (existing) return existing;
  const [inserted] = await tx
    .insert(chatConversations)
    .values({
      companyId: endpoint.companyId,
      endpointId: endpoint.id,
      resourceId: resource.id,
      issueId,
      externalConversationId: `slack:${channel}`,
      externalThreadId,
      sessionGeneration: 1,
      externalLabel: resource.label,
      isDirectMessage: false,
      communicationGuidance: buildChatCommunicationGuidance({
        provider: endpoint.provider,
        isDirectMessage: false,
        communicationInstructions: endpoint.communicationInstructions,
      }),
      state: "active",
      lastActivityAt: new Date(),
    })
    .onConflictDoNothing()
    .returning({ id: chatConversations.id });
  if (inserted) return { taskThread: "bound", conversationId: inserted.id };
  return (await owner()) ?? { taskThread: "not_bound", conversationId: null };
}
