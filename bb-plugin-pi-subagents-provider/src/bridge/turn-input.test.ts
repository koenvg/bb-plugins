import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path2 from "node:path";
import { turnStartParamsSchema } from "@get-bb/plugin-sdk/provider-bridge";
import type { PromptInput } from "@get-bb/plugin-sdk/provider-bridge";
import { expect, it } from "vitest";
import { extractPiPromptInput } from "./turn-input.js";

const { join } = path2;

const selectedSkillMention = function selectedSkillMention(
  name: string,
  start: number,
  source: "command" | "skill" = "skill",
  trigger: "/" | "$" = "/",
) {
  return {
    end: start + name.length + 1,
    resource: {
      argumentHint: null,
      kind: "command" as const,
      label: name,
      name,
      origin: "user" as const,
      source,
      trigger,
    },
    start,
  };
};

const extractText = function extractText(input: PromptInput[]): string | undefined {
  return extractPiPromptInput(input)?.text;
};

it("preserves local file paths with and without text", () => {
  const path = "/workspace/notes.md";
  const marker = `[Attached file "notes.md": ${path}]`;
  const file = {
    mimeType: "text/markdown",
    name: "notes.md",
    path,
    sizeBytes: 6,
    type: "localFile" as const,
  };

  expect(extractText([{ mentions: [], text: "Read this file.", type: "text" }, file])).toBe(
    `Read this file.\n${marker}`,
  );
  expect(extractText([file])).toBe(marker);
});

it.each(["URL", "unreadable local"] as const)(
  "preserves %s image attachments as text notes",
  (kind) => {
    const workspaceDir = mkdtempSync(join(tmpdir(), "bb-pi-image-fallback-"));
    try {
      const location =
        kind === "URL" ? "https://example.com/screenshot.png" : join(workspaceDir, "missing.png");
      const input: PromptInput =
        kind === "URL" ? { type: "image", url: location } : { path: location, type: "localImage" };
      const note = `[Attached image: ${location}]`;

      expect(extractPiPromptInput([input])).toEqual({
        images: [],
        text: note,
      });
      expect(
        extractPiPromptInput([
          { mentions: [], text: "Before", type: "text" },
          input,
          { mentions: [], text: "After", type: "text" },
        ]),
      ).toEqual({ images: [], text: `Before\n${note}\nAfter` });
    } finally {
      rmSync(workspaceDir, { force: true, recursive: true });
    }
  },
);

it("invokes a selected skill through Pi's native command", () => {
  expect(
    extractText([
      {
        mentions: [selectedSkillMention("inspect", 0)],
        text: "/inspect src",
        type: "text",
      },
    ]),
  ).toBe("/skill:inspect src");
});

it("invokes a selected skill without arguments", () => {
  expect(
    extractText([
      {
        mentions: [selectedSkillMention("inspect", 0)],
        text: "/inspect",
        type: "text",
      },
    ]),
  ).toBe("/skill:inspect");
});

it("invokes an explicit skill through Pi's native command", () => {
  expect(
    extractText([
      {
        mentions: [selectedSkillMention("inspect", 0, "skill", "$")],
        text: "$inspect src",
        type: "text" as const,
      },
    ]),
  ).toBe("/skill:inspect src");
});

it("moves a selected skill to Pi's command position and preserves its arguments", () => {
  expect(
    extractText([
      {
        mentions: [selectedSkillMention("inspect", "Please ".length)],
        text: "Please /inspect src",
        type: "text",
      },
    ]),
  ).toBe("/skill:inspect Please  src");
});

it("preserves argument boundary whitespace", () => {
  expect(
    extractText([
      {
        mentions: [selectedSkillMention("inspect", "  before ".length)],
        text: "  before /inspect after  ",
        type: "text",
      },
    ]),
  ).toBe("/skill:inspect  before  after  ");
});

it("preserves text chunks, local files, and local images", () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), "bb-pi-turn-input-"));
  try {
    const imagePath = join(workspaceDir, "screenshot.png");
    const filePath = join(workspaceDir, "context.txt");
    writeFileSync(imagePath, Buffer.from("fake png data"));
    const extracted = extractPiPromptInput([
      { mentions: [], text: "Before", type: "text" },
      { path: filePath, type: "localFile" },
      {
        mentions: [selectedSkillMention("inspect", 0)],
        text: "/inspect after",
        type: "text",
      },
      { path: imagePath, type: "localImage" },
    ]);

    expect(extracted).toEqual({
      images: [
        {
          data: Buffer.from("fake png data").toString("base64"),
          mimeType: "image/png",
          type: "image",
        },
      ],
      text: `/skill:inspect Before\n[Attached file: ${filePath}]\n after`,
    });
  } finally {
    rmSync(workspaceDir, { force: true, recursive: true });
  }
});

it("distinguishes an image-only prompt from empty input", () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), "bb-pi-image-input-"));
  try {
    const imagePath = join(workspaceDir, "screenshot.png");
    writeFileSync(imagePath, Buffer.from("fake png data"));

    expect(extractPiPromptInput([{ path: imagePath, type: "localImage" }])).toEqual({
      images: [
        {
          data: Buffer.from("fake png data").toString("base64"),
          mimeType: "image/png",
          type: "image",
        },
      ],
      text: "",
    });
    expect(extractPiPromptInput([])).toBeNull();
    expect(extractPiPromptInput([{ mentions: [], text: "", type: "text" }])).toBeNull();
  } finally {
    rmSync(workspaceDir, { force: true, recursive: true });
  }
});

it("keeps multiple selected skills unchanged", () => {
  expect(
    extractText([
      {
        mentions: [
          selectedSkillMention("inspect", 0),
          selectedSkillMention("review", "/inspect then ".length),
        ],
        text: "/inspect then /review",
        type: "text",
      },
    ]),
  ).toBe("/inspect then /review");
});

it.each([
  {
    mention: { ...selectedSkillMention("inspect", 0), end: 0 },
    name: "empty",
  },
  {
    mention: { ...selectedSkillMention("inspect", 0), end: 999 },
    name: "out-of-bounds",
  },
  {
    mention: selectedSkillMention("other", 0),
    name: "text mismatch",
  },
])("keeps an invalid skill mention unchanged", ({ mention }) => {
  expect(extractText([{ mentions: [mention], text: "/inspect src", type: "text" }])).toBe(
    "/inspect src",
  );
});

it("keeps selected provider commands and unselected slash text unchanged", () => {
  expect(
    extractText([
      {
        mentions: [selectedSkillMention("inspect", 0, "command")],
        text: "/inspect src",
        type: "text",
      },
    ]),
  ).toBe("/inspect src");
  expect(extractText([{ mentions: [], text: "/inspect src", type: "text" }])).toBe("/inspect src");
});

it("rejects invalid skill mentions at the protocol boundary", () => {
  const validMention = selectedSkillMention("inspect", 0);
  const invalidInputs = [
    {
      mentions: [{ ...validMention, start: -1 }],
      text: "/inspect",
      type: "text",
    },
  ];

  for (const input of invalidInputs) {
    expect(
      turnStartParamsSchema.safeParse({
        clientRequestId: "creq_ab23456789",
        input: [input],
        options: {
          approvalReviewer: null,
          permissionEscalation: null,
          permissionMode: "full",
          permissionScope: "full",
        },
        providerThreadId: "thr_skill_command",
        threadId: "thr_skill_command",
      }).success,
    ).toBe(false);
  }
});
