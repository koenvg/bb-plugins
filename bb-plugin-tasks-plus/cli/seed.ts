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
        name: "Tasks Plugin",
        prefix: nextPrefix("TASKS", prefixes),
        color: "blue",
        folderId: productFolder.id,
        linkedBbProjectId: linkedBbProjectId ?? null,
      },
      {
        name: "Operations",
        prefix: nextPrefix("OPS", prefixes),
        color: "orange",
        folderId: productFolder.id,
        linkedBbProjectId: null,
      },
      {
        name: "Personal",
        prefix: nextPrefix("HOME", prefixes),
        color: "violet",
        folderId: lifeFolder.id,
        linkedBbProjectId: null,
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
        tasksRpcContract.createLabel.input.parse({ projectId: project.id, name, color }),
      ),
    ).label;
  });

  const [backend, ux, automation, blocked, home, errand] = labels;
  if (!backend || !ux || !automation || !blocked || !home || !errand) {
    throw new Error("Missing seed label");
  }
  const tasks: Task[] = [];
  const taskOne = await createTask(domain, {
    projectId: tasksProject.id,
    title: "Polish the task detail panel",
    description: "Finish the detail view and verify markdown rendering.",
    status: "in_progress",
    priority: "urgent",
    dueDate: "2026-07-18",
    labelIds: [ux.id],
  });
  tasks.push(taskOne);
  tasks.push(
    await createTask(domain, {
      projectId: tasksProject.id,
      title: "Add CLI smoke coverage",
      description: "Cover the canonical create, list, show, and update flow.",
      status: "in_review",
      priority: "high",
      labelIds: [backend.id],
    }),
  );
  tasks.push(
    await createTask(domain, {
      projectId: tasksProject.id,
      title: "Document project linking",
      status: "todo",
      priority: "medium",
      parentTaskId: taskOne.id,
      labelIds: [backend.id, ux.id],
    }),
  );
  tasks.push(
    await createTask(domain, {
      projectId: tasksProject.id,
      title: "Archive the old prototype notes",
      status: "done",
      priority: "low",
    }),
  );

  const opsParent = await createTask(domain, {
    projectId: operationsProject.id,
    title: "Prepare the weekly release",
    description: "Coordinate checks, notes, and the rollout window.",
    status: "in_progress",
    priority: "high",
    dueDate: "2026-07-19",
    labelIds: [automation.id],
  });
  tasks.push(opsParent);
  tasks.push(
    await createTask(domain, {
      projectId: operationsProject.id,
      title: "Confirm CI is green",
      status: "todo",
      priority: "urgent",
      parentTaskId: opsParent.id,
      labelIds: [automation.id],
    }),
  );
  tasks.push(
    await createTask(domain, {
      projectId: operationsProject.id,
      title: "Rotate staging credentials",
      status: "backlog",
      priority: "medium",
      labelIds: [blocked.id],
    }),
  );
  tasks.push(
    await createTask(domain, {
      projectId: operationsProject.id,
      title: "Publish release notes",
      status: "done",
      priority: "low",
      labelIds: [automation.id],
    }),
  );

  const homeParent = await createTask(domain, {
    projectId: personalProject.id,
    title: "Plan the weekend reset",
    description: "A short list for getting the house back in shape.",
    status: "todo",
    priority: "medium",
    labelIds: [home.id],
  });
  tasks.push(homeParent);
  tasks.push(
    await createTask(domain, {
      projectId: personalProject.id,
      title: "Pick up groceries",
      status: "todo",
      priority: "high",
      dueDate: "2026-07-17",
      parentTaskId: homeParent.id,
      labelIds: [errand.id],
    }),
  );
  tasks.push(
    await createTask(domain, {
      projectId: personalProject.id,
      title: "Repair the hallway shelf",
      status: "backlog",
      priority: "low",
      labelIds: [home.id],
    }),
  );
  tasks.push(
    await createTask(domain, {
      projectId: personalProject.id,
      title: "Book a dentist appointment",
      status: "canceled",
      priority: "none",
      labelIds: [errand.id],
    }),
  );

  return {
    foldersCreated: 2,
    projectsCreated: projects.length,
    labelsCreated: labels.length,
    tasksCreated: tasks.length,
    linkedBbProjectId: linkedBbProjectId ?? null,
    projects: projects.map((project) => ({
      id: project.id,
      keyPrefix: project.prefix,
      name: project.name,
    })),
  };
};
