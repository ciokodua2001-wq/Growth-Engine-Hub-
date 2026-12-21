import { createHash } from "node:crypto";

/** Deterministic, account-scoped, content-bound operation identifier. */
export function buildTrialOperationKey(params: {
  userId: string;
  kind: string;
  system?: string;
  prompt?: string;
  contentHash?: string;
  label?: string;
  stage?: string;
  projectId?: number | null;
}): string {
  const hash = (params.contentHash
    ? createHash("sha256").update(params.contentHash).digest("hex")
    : createHash("sha256")
        .update(
          [
            params.userId,
            String(params.projectId ?? ""),
            params.kind,
            params.stage ?? "",
            params.label ?? "",
            params.system ?? "",
            params.prompt ?? "",
          ].join("\0"),
        )
        .digest("hex")
  ).slice(0, 32);
  const project = params.projectId != null ? `:p:${params.projectId}` : "";
  const stage = params.stage ? `:s:${params.stage}` : "";
  return `u:${params.userId}${project}:k:${params.kind}${stage}:h:${hash}`;
}

export function contentHashOf(system: string, prompt: string, label?: string): string {
  return createHash("sha256").update(`${label ?? ""}\0${system}\0${prompt}`).digest("hex");
}

/**
 * Conservative input-token upper bound: UTF-8 bytes (covers multilingual /
 * Unicode) plus 25% request-formatting overhead and a fixed envelope.
 * Never under-counts relative to a subword tokenizer.
 */
export function conservativeInputTokenBound(text: string): number {
  return Math.ceil(Buffer.byteLength(text, "utf8") * 1.25) + 64;
}

export function hashRequestContent(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
