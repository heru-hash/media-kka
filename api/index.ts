import type { Request, Response } from "express";
import { createApiApp } from "../serverApp.ts";

const app = createApiApp();

export default function handler(req: Request, res: Response) {
  const rawUrl = req.url || "/";
  const qIndex = rawUrl.indexOf("?");
  const search = qIndex >= 0 ? rawUrl.slice(qIndex + 1) : "";
  const params = new URLSearchParams(search);
  const vpath = params.get("__vpath");

  if (vpath !== null) {
    params.delete("__vpath");
    const cleanQs = params.toString();
    const normalizedPath = `/api/${vpath.replace(/^\/+/, "")}`;
    req.url = cleanQs ? `${normalizedPath}?${cleanQs}` : normalizedPath;
  }

  const anyReq = req as Request & { _body?: boolean; readableEnded?: boolean };
  if (
    anyReq.body !== undefined &&
    anyReq.readableEnded &&
    typeof anyReq._body === "undefined"
  ) {
    anyReq._body = true;
  }

  return app(req, res);
}
