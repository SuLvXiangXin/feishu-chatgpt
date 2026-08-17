import { randomUUID } from "node:crypto";

import { BridgeError } from "../errors.js";
import type { ApprovalRequest } from "../types.js";

export type ApprovalDecision = "approved" | "denied";

interface PendingApproval {
  publicId: string;
  projectId: string;
  requesterId: string;
  expiresAt: number;
  request: ApprovalRequest;
  resolve: (decision: ApprovalDecision) => void;
  timer: NodeJS.Timeout;
}

export interface ApprovalSummary {
  publicId: string;
  projectId: string;
  requesterId: string;
  expiresAt: number;
  method: string;
  params: unknown;
}

export class ApprovalManager {
  readonly #pending = new Map<string, PendingApproval>();

  public request(
    projectId: string,
    requesterId: string,
    request: ApprovalRequest,
    timeoutMs: number,
  ): { publicId: string; decision: Promise<ApprovalDecision> } {
    const publicId = randomUUID().slice(0, 8);
    let resolveDecision: ((decision: ApprovalDecision) => void) | undefined;
    const decision = new Promise<ApprovalDecision>((resolve) => {
      resolveDecision = resolve;
    });
    const timer = setTimeout(() => {
      const pending = this.#pending.get(publicId);
      if (pending === undefined) return;
      this.#pending.delete(publicId);
      pending.resolve("denied");
    }, timeoutMs);
    timer.unref();

    this.#pending.set(publicId, {
      publicId,
      projectId,
      requesterId,
      expiresAt: Date.now() + timeoutMs,
      request,
      resolve: resolveDecision!,
      timer,
    });
    return { publicId, decision };
  }

  public decide(
    publicId: string,
    projectId: string,
    senderId: string,
    decision: ApprovalDecision,
  ): void {
    const pending = this.#pending.get(publicId);
    if (pending === undefined) {
      throw new BridgeError(
        "APPROVAL_NOT_FOUND",
        "The approval request is missing or expired",
      );
    }
    if (pending.projectId !== projectId || pending.requesterId !== senderId) {
      throw new BridgeError(
        "APPROVAL_SENDER_DENIED",
        "Only the original authorized requester can decide this approval",
      );
    }
    clearTimeout(pending.timer);
    this.#pending.delete(publicId);
    pending.resolve(decision);
  }

  public list(projectId: string): ApprovalSummary[] {
    return [...this.#pending.values()]
      .filter((pending) => pending.projectId === projectId)
      .map((pending) => ({
        publicId: pending.publicId,
        projectId: pending.projectId,
        requesterId: pending.requesterId,
        expiresAt: pending.expiresAt,
        method: pending.request.method,
        params: pending.request.params,
      }));
  }

  public denyAll(): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.resolve("denied");
    }
    this.#pending.clear();
  }
}
