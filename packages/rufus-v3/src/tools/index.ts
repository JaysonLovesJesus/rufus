import type { PlanInput } from '../engine';
import { createCommsTools, type CommsOptions } from './comms';
import { fileTools } from './files';
import { ToolRegistry, type ToolContext, type ToolReceipt } from './registry';
import { shellTools } from './shell';

export { ToolRegistry } from './registry';
export type { ToolContext, ToolEffect, ToolReceipt, V3Tool } from './registry';
export type { CommsOptions } from './comms';

export interface DefaultToolOptions extends CommsOptions {
  workspaceDir: string;
  timeoutMs?: number;
}

/** Use the registered tool name as Plan.action and pass its payload in target/detail. */
export async function executePlan(
  plan: PlanInput,
  registry: ToolRegistry,
  ctx: ToolContext,
): Promise<ToolReceipt> {
  const { action, target, detail } = plan;
  let input: unknown;
  switch (action) {
    case 'shell.read':
    case 'shell.run':
      input = { command: detail || target };
      break;
    case 'files.read':
      input = { path: target };
      break;
    case 'files.write':
      input = { path: target, content: detail };
      break;
    case 'files.search':
      input = { path: detail ? target || '.' : '.', query: detail || target };
      break;
    case 'telegram.send':
      input = { message: detail || target };
      break;
    case 'gmail.search':
      input = { query: detail || target };
      break;
    case 'gmail.archive':
      input = { id: target };
      break;
    case 'calendar.update': {
      let changes: unknown;
      try {
        changes = JSON.parse(detail);
      } catch {
        // Let the registered tool report invalid input as a write receipt.
      }
      input = { id: target, changes };
      break;
    }
    default:
      input = { ...plan };
  }
  return registry.execute(action, input, ctx);
}

export class DefaultToolRegistry extends ToolRegistry {
  constructor(options: DefaultToolOptions) {
    super(options.timeoutMs);
    this.context = { workspaceDir: options.workspaceDir };
    for (const tool of [...shellTools, ...fileTools, ...createCommsTools(options)]) this.register(tool);
  }

  private readonly context: ToolContext;

  readonly executePlan = (plan: PlanInput): Promise<ToolReceipt> => executePlan(plan, this, this.context);
}

export function createDefaultToolRegistry(options: DefaultToolOptions): DefaultToolRegistry {
  return new DefaultToolRegistry(options);
}
