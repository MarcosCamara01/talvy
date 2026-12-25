import { TalvyError } from "./errors.js";

/** Enough for the parameters of any action, and small enough that checking a hostile body costs little. */
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

/** Reads the body as text and stops at the limit, whatever `Content-Length` says. */
export async function readBodyText(req: Request, maxBytes: number = DEFAULT_MAX_BODY_BYTES): Promise<string> {
  const refuse = (): never => {
    throw new TalvyError("INVALID_INPUT", `The request body is larger than ${maxBytes} bytes`, {
      httpStatus: 413,
      hint: "Send less at once, or raise maxBodyBytes in the handler config.",
    });
  };
  if (Number(req.headers.get("content-length")) > maxBytes) {
    refuse();
  }
  const reader = req.body?.getReader();
  if (reader === undefined) {
    return req.text();
  }

  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    size += chunk.value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      refuse();
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
  return text + decoder.decode();
}
