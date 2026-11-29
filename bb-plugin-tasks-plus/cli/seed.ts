import type { registerHandlers } from "../api";
import { tasksRpcContract } from "../shared/contract";
import type { Task } from "../shared/contract";
import { allocatePrefix } from "./prefix";

type TasksDomain = ReturnType<typeof registerHandlers>;

interface SeedDemoResult {
  foldersCreated: number;
  projectsCreated: number;
  labelsCreated: number;
  tasksCreated: number;
  linkedBbProjectId: string | null;
  projects: { id: string; keyPrefix: string; name: string }[];
}

const createTask = async function createTask(
  domain: TasksDomain,
  input: {
    projectId: string;
    title: string;
    description?: string;
    status?: Task["status"];
    priority?: Task["priority"];
    dueDate?: string | null;
    parentTaskId?: string | null;
    labelIds?: string[];
  },
): Promise<Task> {
  const parsed = tasksRpcContract.createTask.input.parse(input);
  const result = tasksRpcContract.createTask.output.parse(await domain.createTask(parsed));
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.task;
};

const nextPrefix = function nextPrefix(base: string, used: Set<string>): string {
  const prefix = allocatePrefix(base, used);
  if (prefix === null) {
    throw new Error(`Could not allocate a demo prefix from ${base}`);
  }
  used.add(prefix);
  return prefix;
};

export const seedDemo = async function seedDemo(
  domain: TasksDomain,
  linkedBbProjectId: string | undefined,
): Promise<SeedDemoResult> {
  const existing = tasksRpcContract.listProjects.output.parse(
    await domain.listProjects(tasksRpcContract.listProjects.input.parse({})),
  ).projects;
  const prefixes = new Set(existing.map((project) => project.prefix));

  const productFolder = tasksRpcContract.createFolder.output.parse(
    await domain.createFolder(tasksRpcContract.createFolder.input.parse({ name: "Product" })),
  ).folder;
  const lifeFolder = tasksRpcContract.createFolder.output.parse(
    await domain.createFolder(tasksRpcContract.createFolder.input.parse({ name: "Life" })),
  ).folder;

  const projects = await Array.fromAsync(
    [
      {
        color: "blue",
        folderId: productFolder.id,
        linkedBbProjectId: linkedBbProjectId ?? null,
        name: "Tasks Plugin",
        prefix: nextPrefix("TASKS", prefixes),
      },
      {
        color: "orange",
        folderId: productFolder.id,
        linkedBbProjectId: null,
        name: "Operations",
        prefix: nextPrefix("OPS", prefixes),
      },
      {
        color: "violet",
        folderId: lifeFolder.id,
        linkedBbProjectId: null,
        name: "Personal",
        prefix: nextPrefix("HOME", prefixes),
      },
    ],
    async (input) => {
      return tasksRpcContract.createProject.output.parse(
        await domain.createProject(tasksRpcContract.createProject.input.parse(input)),
      ).project;
    },
  );

  const [tasksProject, operationsProject, personalProject] = projects;
  if (!tasksProject || !operationsProject || !personalProject) {
    throw new Error("Missing seed project");
  }
  const labelSpecs = [
    [tasksProject, "Backend", "blue"],
    [tasksProject, "UX", "violet"],
    [operationsProject, "Automation", "orange"],
    [operationsProject, "Blocked", "red"],
    [personalProject, "Home", "green"],
    [personalProject, "Errand", "yellow"],
  ] as const;
  const labels = await Array.fromAsync(labelSpecs, async ([project, name, color]) => {
    return tasksRpcContract.createLabel.output.parse(
      await domain.createLabel(
        tasksRpcContract.createLabel.input.parse({ color, name, projectId: project.id }),
      ),
    ).label;
  });

  const [backend, ux, automation, blocked, home, errand] = labels;
  if (!backend || !ux || !automation || !blocked || !home || !errand) {
    throw new Error("Missing seed label");
  }
  const tasks: Task[] = [];
  const taskOne = await createTask(domain, {
    description: "Finish the detail view and verify markdown rendering.",
    dueDate: "2026-07-18",
    labelIds: [ux.id],
    priority: "urgent",
    projectId: tasksProject.id,
    status: "in_progress",
    title: "Polish the task detail panel",
  });
  tasks.push(taskOne);
  tasks.push(
    await createTask(domain, {
      description: "Cover the canonical create, list, show, and update flow.",
      labelIds: [backend.id],
      priority: "high",
      projectId: tasksProject.id,
      status: "in_review",
      title: "Add CLI smoke coverage",
    }),
  );
  tasks.push(
    await createTask(domain, {
      labelIds: [backend.id, ux.id],
      parentTaskId: taskOne.id,
      priority: "medium",
      projectId: tasksProject.id,
      status: "todo",
      title: "Document project linking",
    }),
  );
  tasks.push(
    await createTask(domain, {
      priority: "low",
      projectId: tasksProject.id,
      status: "done",
      title: "Archive the old prototype notes",
    }),
  );

  const opsParent = await createTask(domain, {
    description: "Coordinate checks, notes, and the rollout window.",
    dueDate: "2026-07-19",
    labelIds: [automation.id],
    priority: "high",
    projectId: operationsProject.id,
    status: "in_progress",
    title: "Prepare the weekly release",
  });
  tasks.push(opsParent);
  tasks.push(
    await createTask(domain, {
      labelIds: [automation.id],
      parentTaskId: opsParent.id,
      priority: "urgent",
      projectId: operationsProject.id,
      status: "todo",
      title: "Confirm CI is green",
    }),
  );
  tasks.push(
    await createTask(domain, {
      labelIds: [blocked.id],
      priority: "medium",
      projectId: operationsProject.id,
      status: "backlog",
      title: "Rotate staging credentials",
    }),
  );
  tasks.push(
    await createTask(domain, {
      labelIds: [automation.id],
      priority: "low",
      projectId: operationsProject.id,
      status: "done",
      title: "Publish release notes",
    }),
  );

  const homeParent = await createTask(domain, {
    description: "A short list for getting the house back in shape.",
    labelIds: [home.id],
    priority: "medium",
    projectId: personalProject.id,
    status: "todo",
    title: "Plan the weekend reset",
  });
  tasks.push(homeParent);
  tasks.push(
    await createTask(domain, {
      dueDate: "2026-07-17",
      labelIds: [errand.id],
      parentTaskId: homeParent.id,
      priority: "high",
      projectId: personalProject.id,
      status: "todo",
      title: "Pick up groceries",
    }),
  );
  tasks.push(
    await createTask(domain, {
      labelIds: [home.id],
      priority: "low",
      projectId: personalProject.id,
      status: "backlog",
      title: "Repair the hallway shelf",
    }),
  );
  tasks.push(
    await createTask(domain, {
      labelIds: [errand.id],
      priority: "none",
      projectId: personalProject.id,
      status: "canceled",
      title: "Book a dentist appointment",
    }),
  );

  return {
    foldersCreated: 2,
    labelsCreated: labels.length,
    linkedBbProjectId: linkedBbProjectId ?? null,
    projects: projects.map((project) => ({
      id: project.id,
      keyPrefix: project.prefix,
      name: project.name,
    })),
    projectsCreated: projects.length,
    tasksCreated: tasks.length,
  };
};
