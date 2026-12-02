import path from "node:path";
import { cliCommand } from "@get-bb/plugin-sdk";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import {
  publishAttachmentChanged,
  readAttachmentContent,
  saveAttachmentFromBytes,
} from "../attachments";
import { tasksRpcContract } from "../shared/contract";
import { attachmentDownloadUrl } from "../shared/attachments";
import {
  orderedCliFields,
  CliError,
  JSON_OPTION,
  MACHINE_OPTION,
  KEY_POSITIONAL,
  guard,
  groupCommand,
} from "./common";
import type { TasksDomain } from "./common";
import { resolveTask } from "./boundary";
import {
  resolveClientHostId,
  readAttachmentSource,
  writeClientFile,
  attachmentFileName,
} from "./client-files";
import { bytes, table } from "./format";

const { resolve } = path;

export const attachmentCommands = function attachmentCommands(
  bb: BbPluginApi,
  store: TasksApiStore,
  domain: TasksDomain,
) {
  return {
    attachment: groupCommand("attachment", "Add, download, list, or remove task attachments", [
      ["add", "Attach a file to a task"],
      ["get", "Download an attachment to a path"],
      ["list", "List a task's attachments"],
      ["remove", "Remove an attachment"],
    ]),
    "attachment add": cliCommand({
      description:
        "File paths are read from the invoking machine: the thread's machine inside an agent thread, otherwise the server's.",
      options: orderedCliFields([
        [
          "file",
          {
            aliases: ["path", "attach"],
            description: "Source file to upload, at most 25 MB",
            placeholder: "path",
            required: true,
            type: "string",
          },
        ],
        [
          "name",
          {
            description: "Stored file name; defaults to the source basename",
            type: "string",
          },
        ],
        ["machine", MACHINE_OPTION],
        ["json", JSON_OPTION],
      ]),
      positionals: [
        {
          description: "Task key such as ABC-12 or a task ULID",
          name: "key-or-id",
          required: true,
        },
      ],
      run(input, ctx) {
        return guard(async () => {
          const ownerAddress = input.positionals["key-or-id"];
          const sourcePath = resolve(ctx.cwd ?? process.cwd(), input.options.file);
          const task = await resolveTask(domain, ownerAddress);
          const owner = { taskId: task.id };
          const clientHostId = await resolveClientHostId(bb, domain, input.options.machine, ctx);
          const content = await readAttachmentSource(bb, clientHostId, sourcePath);
          const attachment = await saveAttachmentFromBytes(store.tasks, content, {
            ...owner,
            fileName: input.options.name ?? attachmentFileName(sourcePath),
          });
          publishAttachmentChanged(bb, store.tasks, attachment);
          return input.options.json
            ? JSON.stringify({
                attachment,
                url: attachmentDownloadUrl(attachment.id),
              })
            : `Added attachment ${attachment.fileName}  ${attachment.id}`;
        });
      },
      summary: "Attach a file to a task",
    }),
    "attachment get": cliCommand({
      description:
        "The file is written on the invoking machine: the thread's machine inside an agent thread, otherwise the server's.",
      options: orderedCliFields([
        [
          "out",
          {
            aliases: ["output", "to"],
            description: "Destination path; missing parent directories are created",
            placeholder: "path",
            required: true,
            short: "o",
            type: "string",
          },
        ],
        ["machine", MACHINE_OPTION],
        ["json", JSON_OPTION],
      ]),
      positionals: [
        {
          description: "Attachment ULID from bb tasks attachment list",
          name: "attachment-id",
          required: true,
        },
      ],
      run(input, ctx) {
        return guard(async () => {
          const outPath = resolve(ctx.cwd ?? process.cwd(), input.options.out);
          const clientHostId = await resolveClientHostId(bb, domain, input.options.machine, ctx);
          const { attachment, content } = await readAttachmentContent(
            store.tasks,
            input.positionals["attachment-id"],
          );
          await writeClientFile(bb, clientHostId, outPath, content);
          return input.options.json
            ? JSON.stringify({ attachment, out: outPath })
            : `Saved ${attachment.fileName}  ${outPath}`;
        });
      },
      summary: "Download an attachment to a path",
    }),
    "attachment list": cliCommand({
      options: { json: JSON_OPTION },
      positionals: [KEY_POSITIONAL],
      run(input) {
        return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const attachments = store.tasks.listTaskAttachments(task.id);
          return input.options.json
            ? JSON.stringify(
                orderedCliFields([
                  ["task", task],
                  ["attachments", attachments],
                ]),
              )
            : table(
                ["ID", "NAME", "TYPE", "SIZE"],
                attachments.map((attachment) => [
                  attachment.id,
                  attachment.fileName,
                  attachment.mime,
                  bytes(attachment.sizeBytes),
                ]),
                "No attachments.",
              );
        });
      },
      summary: "List a task's attachments",
    }),
    "attachment remove": cliCommand({
      options: orderedCliFields([
        [
          "remove-references",
          {
            description: "Also strip the attachment's links from the task description",
            type: "boolean",
          },
        ],
        ["json", JSON_OPTION],
      ]),
      positionals: [
        {
          description: "Attachment ULID from bb tasks attachment list",
          name: "attachment-id",
          required: true,
        },
      ],
      run(input) {
        return guard(async () => {
          const attachmentId = input.positionals["attachment-id"];
          const result = tasksRpcContract.deleteAttachment.output.parse(
            await domain.deleteAttachment(
              tasksRpcContract.deleteAttachment.input.parse({
                attachmentId: attachmentId.trim(),
                removeDescriptionReferences: input.options["remove-references"],
              }),
            ),
          );
          if (!result.ok) {
            throw new CliError(result.error.message);
          }
          if (!result.deleted) {
            throw new CliError(`attachment not found: ${attachmentId}`, {
              code: "attachment_not_found",
            });
          }
          return input.options.json
            ? JSON.stringify(
                orderedCliFields([
                  ["deleted", true],
                  ["attachment", result.attachment],
                ]),
              )
            : `Removed attachment ${result.attachment.fileName}  ${result.attachment.id}`;
        });
      },
      summary: "Remove an attachment",
    }),
  };
};
