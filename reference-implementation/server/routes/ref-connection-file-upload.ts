// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { ConnectionFileUploadError, CONNECTION_UPLOAD_CHUNK_BYTES, type ConnectionUploadFile, type ConnectionUploadOwner, type createConnectionFileUploads } from "../connection-file-uploads.ts";
import { safeConnectionUploadPath } from "../connection-upload-path.ts";
import { CONNECTION_UPLOAD_INLINE_DIGEST_BYTES, CONNECTION_UPLOAD_MAX_FILES, connectionUploadFileSizeMessage } from "../manual-upload-limits.ts";
import type { ConnectorManifestLike } from "../connection-setup-plan.ts";
import { staticSecretFileUploadFromManifest } from "../connection-file-upload-setup.ts";
import type { ReadAuthority } from "../read-authority.ts";
import type { PersonScope } from "../person-scope.ts";
import { isRecoveredFragmentBinding } from "../recovered-fragment.ts";
import { PDPP_MANUAL_UPLOAD_STREAM_CONTENT_TYPE } from "../transport.ts";
import { assertRouteGuards, type MiddlewareHandler, type PdppErrorFn, type RouteArg } from "./_route-contract.ts";

type UploadSetup = NonNullable<ReturnType<typeof staticSecretFileUploadFromManifest>>;
interface Request {
  readonly readAuthority?: ReadAuthority;
  readonly params: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, unknown>>;
  readonly body?: unknown;
  readonly is?: (contentType: string) => unknown;
}
interface Response {
  json: (body: unknown) => unknown;
  status: (code: number) => Response;
}
type Handler = (req: Request, res: Response) => Promise<void>;
interface App {
  get: (path: string, ...args: RouteArg<Handler>[]) => unknown;
  post: (path: string, ...args: RouteArg<Handler>[]) => unknown;
}

interface Context {
  readonly uploads: ReturnType<typeof createConnectionFileUploads>;
  readonly ownerPersonScope: (req: Request) => PersonScope;
  readonly fileImportSignIn: (owner: ConnectionUploadOwner, runId: string, scope: PersonScope, browserBinding: boolean | null) =>
    Promise<"waiting" | "checking" | "clear">;
  readonly requireOwnerSession: MiddlewareHandler;
  readonly requireReadAuthority: MiddlewareHandler;
  readonly getConnection: (id: string, subject: string) => Promise<{ connectorId: string; status: string; sourceBinding?: unknown } | null>;
  readonly getManifest: (connectorId: string) => Promise<ConnectorManifestLike | null>;
  readonly pdppError: PdppErrorFn;
  readonly handleError: (res: Response, error: unknown) => void;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function parseFile(value: unknown, setup: UploadSetup): ConnectionUploadFile {
  const { path, size, sha256, archive } = record(value);
  if (typeof path !== "string" || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 ||
    typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256) || (archive !== undefined && archive !== true)) {
    throw new ConnectionFileUploadError(400, "upload_files_invalid", "Each file needs a valid name, size and checksum. Select the files again.");
  }
  if (!safeConnectionUploadPath(path)) {
    throw new ConnectionFileUploadError(400, "upload_path_invalid", "A file has an unsupported name. Rename it and select the files again.");
  }
  const fileMax = setup.validation?.maxFileBytes;
  if (!archive && fileMax !== null && fileMax !== undefined && size > fileMax) {
    throw new ConnectionFileUploadError(413, "upload_file_too_large", connectionUploadFileSizeMessage(path));
  }
  return { path, size, sha256, ...(archive && { archive }) };
}

function acceptedPrimary(path: string, setup: UploadSetup): boolean {
  return setup.acceptedFileNames.includes(path) || setup.acceptedFileExtensions.some((ext) => path.toLowerCase().endsWith(ext)) ||
    (setup.acceptedFileNames.length === 0 && setup.acceptedFileExtensions.length === 0);
}

function parseFiles(body: unknown, setup: UploadSetup): ConnectionUploadFile[] {
  const files = record(body).files;
  if (!Array.isArray(files)) throw new ConnectionFileUploadError(400, "upload_files_invalid", "Choose a file to upload.");
  const entries = files.map((value) => parseFile(value, setup));
  const roots = entries.filter((entry) => !entry.archive && !entry.path.includes("/"));
  const archives = entries.filter((entry) => entry.archive);
  const primary = roots[0];
  const allowed = primary && primary.size > 0 && acceptedPrimary(primary.path, setup);
  const validArchive = archives.length === 0 || (archives.length === 1 && entries.length === 2 &&
    !archives[0]?.path.includes("/") && archives[0]?.path.toLowerCase().endsWith(".zip"));
  if (roots.length !== 1 || !allowed || !validArchive || (!setup.folderSelection && entries.length !== 1)) {
    throw new ConnectionFileUploadError(400, "upload_files_invalid", "Choose the file in the format this source asks for.");
  }
  return entries;
}

function bundle(body: unknown, setup: UploadSetup, directory: string): string {
  const fields = record(record(body).fields);
  const supplied = new Map<string, string>([[setup.directoryField.name, directory]]);
  for (const field of setup.capture.fields) {
    if (field === setup.directoryField) continue;
    const value = fields[field.name];
    if (!field.required && typeof value === "string" && !value.trim()) continue;
    if (typeof value === "string" && value.trim() && value.length <= 8192 && !value.includes("\0")) {
      supplied.set(field.name, value);
    } else if (field.required || value !== undefined) {
      throw new ConnectionFileUploadError(400, "upload_fields_invalid", "Fill in the required fields for the selected file.");
    }
  }
  return JSON.stringify(Object.fromEntries(supplied));
}

function rawBody(req: Request): AsyncIterable<Uint8Array> {
  const body = req.body as Partial<AsyncIterable<Uint8Array>> | null | undefined;
  if (!req.is?.(PDPP_MANUAL_UPLOAD_STREAM_CONTENT_TYPE) || typeof body?.[Symbol.asyncIterator] !== "function") {
    throw new ConnectionFileUploadError(415, "upload_stream_required", "Send the file part as a byte stream.");
  }
  return body as AsyncIterable<Uint8Array>;
}

function selectionOmissions(body: Readonly<Record<string, unknown>>) {
  const unreadable = body.unreadable_count ?? 0;
  const oversized = body.oversized_count ?? 0;
  if (typeof unreadable !== "number" || typeof oversized !== "number" ||
      !Number.isSafeInteger(unreadable) || !Number.isSafeInteger(oversized) ||
      unreadable < 0 || oversized < 0 || unreadable + oversized > CONNECTION_UPLOAD_MAX_FILES) {
    throw new ConnectionFileUploadError(400, "upload_files_invalid", "Select the folder again.");
  }
  return { unreadable, oversized };
}

export function mountRefConnectionFileUpload(app: App, ctx: Context): void {
  assertRouteGuards("Connection file upload", ctx, ["requireOwnerSession", "requireReadAuthority"]);
  const prefix = "/_ref/connections/:connectionId/file-upload";
  const guards = [ctx.requireOwnerSession, ctx.requireReadAuthority] as const;
  const withOwner = (action: (req: Request, owner: ConnectionUploadOwner, setup: UploadSetup, status: string, scope: PersonScope) => Promise<unknown>): Handler =>
    async (req, res) => {
      try {
        if (req.readAuthority?.access !== "own_data") {
          ctx.pdppError(res, 403, "permission_error", "Owner session required");
          return;
        }
        const connectionId = req.params.connectionId ?? "";
        const scope = ctx.ownerPersonScope(req);
        const ownerSubjectId = scope.personId;
        const target = await ctx.getConnection(connectionId, ownerSubjectId);
        if (!target || !["draft", "active", "paused"].includes(target.status) || isRecoveredFragmentBinding(target.sourceBinding) || record(target.sourceBinding).kind === "provider_auth_account") {
          throw new ConnectionFileUploadError(404, "upload_source_not_found", "This source is unavailable for uploads.");
        }
        const setup = staticSecretFileUploadFromManifest(await ctx.getManifest(target.connectorId));
        if (!setup) throw new ConnectionFileUploadError(409, "upload_source_unsupported", "This source does not accept file uploads.");
        res.status(200).json(await action(req, { connectionId, connectorId: target.connectorId, ownerSubjectId }, setup, target.status, scope));
      } catch (error) {
        if (error instanceof ConnectionFileUploadError) ctx.pdppError(res, error.status, error.code, error.message, null, error.details);
        else if ((error as NodeJS.ErrnoException).code === "ENOSPC") ctx.pdppError(res, 507, "upload_disk_full", "The server ran out of space while saving the files.");
        else ctx.handleError(res, error);
      }
    };

  const stillOwned = (owner: ConnectionUploadOwner) => async () => {
    const current = await ctx.getConnection(owner.connectionId, owner.ownerSubjectId);
    return current?.connectorId === owner.connectorId && ["draft", "active", "paused"].includes(current.status);
  };

  function signInProjection(scope: PersonScope, owner: ConnectionUploadOwner, setup: UploadSetup) {
    const runs = new Map<string, ReturnType<Context["fileImportSignIn"]>>();
    return async <T extends { state: string; run_id: string | null }>(receipt: T) => {
      if (receipt.state !== "ready") return receipt;
      if (!receipt.run_id) return { ...receipt, checking_for_sign_in: setup.browserBinding !== false };
      let result = runs.get(receipt.run_id);
      if (!result) {
        result = ctx.fileImportSignIn(owner, receipt.run_id, scope, setup.browserBinding);
        runs.set(receipt.run_id, result);
      }
      const state = await result;
      return { ...receipt, ...(state === "waiting" && { waiting_for_sign_in: true }), checking_for_sign_in: state === "checking" };
    };
  }

  app.get(prefix, ...guards, withOwner(async (req, owner, setup, status, scope) => {
    const runId = typeof req.query?.run_id === "string" ? req.query.run_id : undefined;
    const snapshot = await ctx.uploads.snapshot(owner, runId);
    const withSignIn = signInProjection(scope, owner, setup);
    const [runUpload, upload, current] = await Promise.all([
      snapshot.run_upload ? withSignIn(snapshot.run_upload) : null,
      snapshot.upload ? withSignIn(snapshot.upload) : null,
      snapshot.current ? withSignIn(snapshot.current) : null,
    ]);
    return { ...snapshot, status, folder_reuse: setup.folderSelection,
      ...(runUpload && { run_upload: runUpload }), upload, current };
  }));
  app.post(prefix, ...guards, withOwner((req, owner, setup) => {
    const body = record(req.body);
    const { unreadable, oversized } = selectionOmissions(body);
    if (body.reuse_primary === true) {
      if (!setup.folderSelection) throw new ConnectionFileUploadError(400, "upload_files_invalid", "This source does not accept folders.");
      let selection: { count: number; total: number } | { archive: ConnectionUploadFile };
      if (body.layout === "folder" && typeof body.file_count === "number" && typeof body.total_bytes === "number") {
        selection = { count: body.file_count, total: body.total_bytes };
      } else {
        const candidate = Array.isArray(body.files) && body.files.length === 1 ? parseFile(body.files[0], setup) : null;
        if (!candidate?.archive || candidate.path.includes("/") || !candidate.path.toLowerCase().endsWith(".zip")) {
          throw new ConnectionFileUploadError(400, "upload_files_invalid", "Choose the folder or its ZIP.");
        }
        selection = { archive: candidate };
      }
      return ctx.uploads.beginWithSavedPrimary(owner, selection, setup.directoryField.name,
        (file) => acceptedPrimary(file.path, setup) && file.size <= (setup.validation?.maxFileBytes ?? Infinity),
        (fields, directory) => bundle({ fields }, setup, directory), stillOwned(owner),
        typeof body.reuse_from === "string" ? body.reuse_from : undefined, unreadable, oversized);
    }
    if (body.layout !== "folder") return ctx.uploads.begin(owner, parseFiles(body, setup));
    const { file_count: count, total_bytes: total, primary_name: primary } = body;
    if (!setup.folderSelection || typeof count !== "number" || typeof total !== "number" || typeof primary !== "string" ||
      !acceptedPrimary(primary, setup)) {
      throw new ConnectionFileUploadError(400, "upload_files_invalid", "Choose the file in the format this source asks for and select its folder separately.");
    }
    return ctx.uploads.beginFolder(owner, count, total, primary, unreadable, oversized);
  }));
  app.get(`${prefix}/:uploadId`, ...guards, withOwner(async (req, owner, setup, _status, scope) => {
    const id = req.params.uploadId ?? "";
    const manifestIndex = req.query?.manifest_index;
    if (typeof manifestIndex === "string" && /^\d+$/.test(manifestIndex)) {
      return ctx.uploads.folderManifest(owner, id, Number(manifestIndex));
    }
    return signInProjection(scope, owner, setup)(await ctx.uploads.status(owner, id));
  }));
  app.post(`${prefix}/:uploadId/relist`, ...guards, withOwner((req, owner) => {
    const body = record(req.body);
    const { file_count: count, total_bytes: total } = body;
    const { unreadable, oversized } = selectionOmissions(body);
    if (typeof count !== "number" || typeof total !== "number" || !Number.isSafeInteger(count)) {
      throw new ConnectionFileUploadError(400, "upload_files_invalid", "Select the folder again.");
    }
    return ctx.uploads.relistFolder(owner, req.params.uploadId ?? "", count, total, unreadable, stillOwned(owner), oversized);
  }));
  app.post(`${prefix}/:uploadId/omit`, ...guards, withOwner((req, owner) => {
    const { page, indexes } = record(req.body);
    if (typeof page !== "number" || !Number.isSafeInteger(page) || !Array.isArray(indexes)) {
      throw new ConnectionFileUploadError(400, "upload_files_invalid", "Select which files to leave out.");
    }
    return ctx.uploads.omitFolderFiles(owner, req.params.uploadId ?? "", page, indexes, stillOwned(owner));
  }));
  app.post(`${prefix}/:uploadId/chunk`, { bodyLimit: CONNECTION_UPLOAD_CHUNK_BYTES }, ...guards,
    withOwner((req, owner, setup) => {
      const { index, offset, part } = req.query ?? {};
      const id = req.params.uploadId ?? "";
      if (typeof index !== "string" || !/^\d+$/.test(index)) {
        throw new ConnectionFileUploadError(400, "upload_offset_invalid", "Specify which file and where to continue.");
      }
      if (part === "manifest") {
        return ctx.uploads.appendFolderManifest(owner, id, Number(index), rawBody(req), (value) => {
          const file = parseFile(value, setup);
          if (file.archive) throw new ConnectionFileUploadError(400, "upload_files_invalid", "Select the folder or upload its ZIP separately.");
          return file;
        }, stillOwned(owner));
      }
      if (typeof offset !== "string" || !/^\d+$/.test(offset)) {
        throw new ConnectionFileUploadError(400, "upload_offset_invalid", "Specify which file and where to continue.");
      }
      if (part === "folder") return ctx.uploads.appendFolderPart(owner, id, Number(index), Number(offset), rawBody(req), stillOwned(owner));
      return ctx.uploads.append(owner, id, Number(index), Number(offset), rawBody(req), stillOwned(owner));
    }));
  app.post(`${prefix}/:uploadId/activate`, ...guards, withOwner((req, owner) => ctx.uploads.activate(owner, req.params.uploadId ?? "")));
  app.post(`${prefix}/:uploadId/retry`, ...guards, withOwner((req, owner) => ctx.uploads.retry(owner, req.params.uploadId ?? "")));
  app.post(`${prefix}/:uploadId/discard`, ...guards, withOwner((req, owner) => ctx.uploads.discard(owner, req.params.uploadId ?? "")));
  // Verifying a large file or unpacking a ZIP can outlast the console proxy's
  // idle deadline. The owner can poll the same receipt as the server saves it.
  const saving = new Map<string, { state: "working" } | { state: "failed"; error: unknown }>();
  app.post(`${prefix}/:uploadId/submit`, ...guards, withOwner(async (req, owner, setup, status, scope) => {
    const id = req.params.uploadId ?? "";
    const authorized = stillOwned(owner);
    const maxFileBytes = setup.validation?.maxFileBytes ?? undefined;
    if (req.query?.defer === "true") {
      const receipt = await ctx.uploads.status(owner, id);
      const attempt = saving.get(id);
      if (attempt?.state === "working") return { pending: true };
      if (attempt?.state === "failed") {
        saving.delete(id);
        throw attempt.error;
      }
      const needsBackground = receipt.folder?.verify_large_files ||
        receipt.files.some((file) => file.archive || file.size > CONNECTION_UPLOAD_INLINE_DIGEST_BYTES);
      if (receipt.state === "uploading" && needsBackground) {
        saving.set(id, { state: "working" });
        void ctx.uploads.complete(owner, id, authorized, maxFileBytes).then(
          () => { saving.delete(id); },
          (error: unknown) => {
            const failure = { state: "failed", error } as const;
            saving.set(id, failure);
            setTimeout(() => {
              if (saving.get(id) === failure) saving.delete(id);
            }, 5 * 60 * 1000).unref();
          },
        );
        return { pending: true };
      }
    }
    await ctx.uploads.complete(owner, id, authorized, maxFileBytes);
    const upload = await ctx.uploads.submit(owner, id, (directory) => bundle(req.body, setup, directory), authorized, record(req.body).fields === undefined);
    return { upload: await signInProjection(scope, owner, setup)(upload), status };
  }));
}
