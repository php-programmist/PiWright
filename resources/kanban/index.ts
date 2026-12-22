import { Type } from 'typebox'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import {
  kanbanBlocks,
  kanbanChecklist,
  kanbanColumn,
  kanbanComment,
  kanbanCreateCard,
  kanbanGetCard,
  kanbanListCards,
  kanbanMove,
  kanbanPickTask,
  kanbanSearch,
  kanbanUpdateCard,
  kanbanWorkflow,
  type KanbanToolEnv,
  type KanbanToolResult
} from './lib/tools'

/** Расширение канбана PiWright: туы канбан-доски для агента. Хранение — lib/ (core/root/store/tools):
 *  доски в `<gitCommonRoot>/.piwright/kanban/<boardId>.json`, формат и CAS-протокол — spec/kanban-plan.md §1–§2. */

const BOARD_PARAM = Type.Optional(
  Type.String({
    description:
      'Board id (b-xxxxxxxx) or board name in the project selected by project (current project when project is omitted). The first board when omitted.'
  })
)

const PROJECT_PARAM = Type.Optional(
  Type.String({
    description:
      'Folder of another project (absolute, or relative to the session cwd) — not a project name. Omitted — the current project. Resolved on the session backend filesystem. When set and board is omitted, the first existing board is used; if that project has no boards, only kanban_create_card creates a Default board — other tools return an error.'
  })
)

function env(ctx: { cwd: string; sessionManager: { getSessionId(): string; getSessionName(): string | undefined } }): KanbanToolEnv {
  return {
    cwd: ctx.cwd,
    session: { id: ctx.sessionManager.getSessionId(), name: ctx.sessionManager.getSessionName() ?? '' }
  }
}

function run(result: Promise<KanbanToolResult>) {
  return result.then((resolved) => ({
    content: [
      { type: 'text' as const, text: resolved.text },
      ...(resolved.images ?? []).map((image) => ({
        type: 'image' as const,
        data: image.data,
        mimeType: image.mimeType
      }))
    ],
    details: resolved.details
  }))
}

export default function (pi: ExtensionAPI): void {
  pi.registerTool({
    name: 'kanban_pick_task',
    label: 'Kanban: pick task',
    description:
      'Read a kanban task to work on: with id — that exact card, without id — the first card of the given column. Returns the card with the workflow bound to its column. Renames the current session to the card title and adds one session-link comment. The card is NOT moved — move it with kanban_move according to the workflow when appropriate. Call this when the user asks to take or work on a task from the kanban board, including when they give a card id.',
    promptSnippet: 'kanban_pick_task: read a kanban task by id or the first card of an explicit column; renames the session and links it; card is not moved',
    promptGuidelines: [
      'When taking a kanban task: call kanban_pick_task first (with the card id if the user gave one, otherwise with the column). The tool renames the session to the card title and adds a session-link comment — do not call rename_session or add another session-link comment for that pick. The result includes the workflow of the card\'s column, follow it. Move the card with kanban_move only when the workflow says so.',
      'Card images are returned as image blocks in the same result — study them before implementing. The attachments/ paths are relative to <repoRoot>/.piwright/kanban, so use the absolute path printed next to each file to read it directly.',
      'If the card has no acceptance checklist yet, propose one after you have asked the user your clarifying questions (ask_question): 3–7 concrete, verifiable acceptance criteria derived from the task and the answers, and add them with kanban_checklist (action add). Never mark checklist items done — only the user checks them off during acceptance.'
    ],
    parameters: Type.Object({
      board: BOARD_PARAM,
      project: PROJECT_PARAM,
      column: Type.Optional(
        Type.String({ description: 'Column name or id (e.g. Todo); the first card of this column is picked. Required when id is omitted.' })
      ),
      id: Type.Optional(Type.String({ description: 'Card id (c-xxxxxxxx); picks this exact card from any column.' }))
    }),
    executionMode: 'sequential',
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const resolved = await kanbanPickTask(env(ctx), params)
      const name = resolved.details?.sessionName
      if (typeof name === 'string' && name.length > 0) pi.setSessionName(name)
      return run(Promise.resolve(resolved))
    }
  })

  pi.registerTool({
    name: 'kanban_list_cards',
    label: 'Kanban: list cards',
    description:
      'List kanban cards: a specific column (by name or id) or all columns, positions first. Compact render: id, column, title.',
    promptSnippet: 'kanban_list_cards: list kanban cards of a column or the whole board',
    parameters: Type.Object({
      board: BOARD_PARAM,
      project: PROJECT_PARAM,
      column: Type.Optional(Type.String({ description: 'Column name or id; all columns when omitted.' })),
      limit: Type.Optional(Type.Number({ description: 'Max cards per column, 1–100 (default 20).' }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return run(kanbanListCards(env(ctx), params))
    }
  })

  pi.registerTool({
    name: 'kanban_search',
    label: 'Kanban: search cards',
    description: 'Fuzzy-search kanban cards by title and description; returns the top matches with ids and columns.',
    promptSnippet: 'kanban_search: fuzzy-search kanban cards',
    parameters: Type.Object({
      board: BOARD_PARAM,
      project: PROJECT_PARAM,
      query: Type.String({ description: 'Search query: words or a phrase matched against titles and descriptions.' })
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return run(kanbanSearch(env(ctx), params))
    }
  })

  pi.registerTool({
    name: 'kanban_get_card',
    label: 'Kanban: get card',
    description: 'Return one kanban card in full: description, images, comments with session and commit references.',
    promptSnippet: 'kanban_get_card: full kanban card by id',
    promptGuidelines: [
      'Card images are returned as image blocks in the same result — study them before acting. The attachments/ paths are relative to <repoRoot>/.piwright/kanban, so use the absolute path printed next to each file to read it directly.'
    ],
    parameters: Type.Object({
      board: BOARD_PARAM,
      project: PROJECT_PARAM,
      id: Type.String({ description: 'Card id (c-xxxxxxxx).' })
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return run(kanbanGetCard(env(ctx), params))
    }
  })

  pi.registerTool({
    name: 'kanban_create_card',
    label: 'Kanban: create card',
    description:
      'Create a kanban card (default column: Backlog). Pass project to write into another project folder; omit board to use the first board there (creates a Default board when that project has none).',
    promptSnippet: 'kanban_create_card: create a kanban card, optionally in another project folder',
    parameters: Type.Object({
      board: BOARD_PARAM,
      project: PROJECT_PARAM,
      title: Type.String({ description: 'Card title, 1–300 characters.' }),
      description: Type.Optional(Type.String({ description: 'Card description (optional).' })),
      column: Type.Optional(Type.String({ description: 'Column name or id; Backlog when omitted.' }))
    }),
    executionMode: 'sequential',
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return run(kanbanCreateCard(env(ctx), params))
    }
  })

  pi.registerTool({
    name: 'kanban_update_card',
    label: 'Kanban: update card',
    description: 'Update a kanban card title and/or description.',
    promptSnippet: 'kanban_update_card: edit kanban card title/description',
    parameters: Type.Object({
      board: BOARD_PARAM,
      project: PROJECT_PARAM,
      id: Type.String({ description: 'Card id (c-xxxxxxxx).' }),
      title: Type.Optional(Type.String({ description: 'New title; unchanged when omitted.' })),
      description: Type.Optional(Type.String({ description: 'New description; unchanged when omitted.' }))
    }),
    executionMode: 'sequential',
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return run(kanbanUpdateCard(env(ctx), params))
    }
  })

  pi.registerTool({
    name: 'kanban_comment',
    label: 'Kanban: comment card',
    description:
      'Add an agent comment to a kanban card. Optionally link the current session (sessionName), commit refs, and attach image files (copied into the board attachments).',
    promptSnippet: 'kanban_comment: comment on a kanban card',
    promptGuidelines: [
      'When finishing a kanban task, add two comments to the card: one with the session link (sessionName), another with a short completion report. Always pass commit hashes via the commits parameter (hash + optional message), never as plain text in the body — only structured commits render as clickable badges.'
    ],
    parameters: Type.Object({
      board: BOARD_PARAM,
      project: PROJECT_PARAM,
      id: Type.String({ description: 'Card id (c-xxxxxxxx).' }),
      text: Type.String({ description: 'Comment text, 1–10000 characters.' }),
      sessionName: Type.Optional(Type.String({ description: 'Session name to reference; defaults to the current session name.' })),
      role: Type.Optional(Type.String({ description: "Agent role label stored on the comment, e.g. 'developer' (default) or 'QA'." })),
      commits: Type.Optional(
        Type.Array(
          Type.Object({
            hash: Type.String({ description: 'Commit hash.' }),
            message: Type.Optional(Type.String({ description: 'Commit message (optional).' }))
          }),
          { description: 'Commits related to this comment.' }
        )
      ),
      images: Type.Optional(Type.Array(Type.String(), { description: 'Paths of image files to attach (absolute or relative to the project).' }))
    }),
    executionMode: 'sequential',
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return run(kanbanComment(env(ctx), params))
    }
  })

  pi.registerTool({
    name: 'kanban_move',
    label: 'Kanban: move card',
    description:
      'Move a kanban card to another column (by name or id), optionally adding a comment in the same atomic update. Use this to move a finished task to Review.',
    promptSnippet: 'kanban_move: move a kanban card to another column',
    parameters: Type.Object({
      board: BOARD_PARAM,
      project: PROJECT_PARAM,
      id: Type.String({ description: 'Card id (c-xxxxxxxx).' }),
      column: Type.String({ description: 'Target column name or id.' }),
      comment: Type.Optional(Type.String({ description: 'Optional comment added with the move.' })),
      sessionName: Type.Optional(Type.String({ description: 'Session name to reference in the comment.' })),
      role: Type.Optional(Type.String({ description: "Agent role label for the comment, e.g. 'developer' (default) or 'QA'." })),
      commits: Type.Optional(
        Type.Array(
          Type.Object({
            hash: Type.String({ description: 'Commit hash.' }),
            message: Type.Optional(Type.String({ description: 'Commit message (optional).' }))
          }),
          { description: 'Commits related to the move.' }
        )
      )
    }),
    executionMode: 'sequential',
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return run(kanbanMove(env(ctx), params))
    }
  })

  pi.registerTool({
    name: 'kanban_checklist',
    label: 'Kanban: checklist',
    description:
      'Manage the acceptance checklist of a kanban card: add items (one call, several texts), update or remove an item by id. The checklist is shown to the agent in kanban_pick_task/kanban_get_card. Marking an item done is reserved for the user — the agent cannot and must not toggle items.',
    promptSnippet: 'kanban_checklist: add/update/remove acceptance checklist items of a card (done is user-only)',
    promptGuidelines: [
      'After clarifying questions on a task without a checklist, propose 3–7 verifiable acceptance criteria and add them with kanban_checklist (action add, items: [...]). Item ids are returned by the tool and shown in pick/get readback as (k-xxxxxxxx).'
    ],
    parameters: Type.Object({
      board: BOARD_PARAM,
      project: PROJECT_PARAM,
      id: Type.String({ description: 'Card id (c-xxxxxxxx).' }),
      action: Type.Union([Type.Literal('add'), Type.Literal('update'), Type.Literal('remove')], {
        description: 'Checklist operation.'
      }),
      items: Type.Optional(
        Type.Array(Type.String(), { description: 'add action: item texts (1–500 characters each); several at once.' })
      ),
      itemId: Type.Optional(Type.String({ description: 'update/remove actions: checklist item id (k-xxxxxxxx).' })),
      text: Type.Optional(Type.String({ description: 'update action: new item text, 1–500 characters.' }))
    }),
    executionMode: 'sequential',
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return run(kanbanChecklist(env(ctx), params))
    }
  })

  pi.registerTool({
    name: 'kanban_blocks',
    label: 'Kanban: blocks',
    description:
      'Manage the list of tasks THIS card blocks (downstream tasks): add targets (cardId + optional board + optional project folder of another repo) or remove an entry by itemId. Cross-repo targets are rendered with a project badge in the UI.',
    promptSnippet: 'kanban_blocks: add/remove the tasks this card blocks (targets may live in other repos via project)',
    promptGuidelines: [
      'When the task you are working on blocks other tasks (they must not start until this card is done), record them with kanban_blocks (action add, targets: [{ cardId, board?, project? }]); targets in other repositories are addressed by target.project — the absolute folder of that repo.'
    ],
    parameters: Type.Object({
      board: BOARD_PARAM,
      project: PROJECT_PARAM,
      id: Type.String({ description: 'Card id (c-xxxxxxxx) — the blocking card.' }),
      action: Type.Union([Type.Literal('add'), Type.Literal('remove')], {
        description: 'Blocks operation.'
      }),
      targets: Type.Optional(
        Type.Array(
          Type.Object({
            cardId: Type.String({ description: 'Target card id (c-xxxxxxxx) blocked by this card.' }),
            board: Type.Optional(Type.String({ description: 'Target board id (b-xxxxxxxx) or name; the source board when omitted.' })),
            project: Type.Optional(
              Type.String({ description: 'Folder of another project holding the target (absolute, or relative to the session cwd); the source project when omitted.' })
            )
          }),
          { description: 'add action: cards this card blocks; several at once.' }
        )
      ),
      itemId: Type.Optional(Type.String({ description: 'remove action: block entry id (x-xxxxxxxx).' }))
    }),
    executionMode: 'sequential',
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return run(kanbanBlocks(env(ctx), params))
    }
  })

  pi.registerTool({
    name: 'kanban_column',
    label: 'Kanban: column admin',
    description:
      'Manage kanban columns: create, rename, delete (its cards move to Backlog), or move a column to another position. The last column cannot be deleted.',
    promptSnippet: 'kanban_column: create/rename/delete/move a kanban column',
    parameters: Type.Object({
      board: BOARD_PARAM,
      project: PROJECT_PARAM,
      action: Type.Union([
        Type.Literal('create'),
        Type.Literal('rename'),
        Type.Literal('delete'),
        Type.Literal('move')
      ], { description: 'Column operation.' }),
      name: Type.String({ description: 'Column name or id; for create — the name of the new column.' }),
      newName: Type.Optional(Type.String({ description: 'New name (rename action only).' })),
      afterColumn: Type.Optional(Type.String({ description: 'Move action: place the column right after this one (name or id); omitted — move to the end.' }))
    }),
    executionMode: 'sequential',
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return run(kanbanColumn(env(ctx), params))
    }
  })

  pi.registerTool({
    name: 'kanban_workflow',
    label: 'Kanban: workflow',
    description:
      'Read kanban workflows (one per column, shown with their column) or a single column workflow; with column and text — create or replace the workflow text for that column. Without arguments — lists all workflows.',
    promptSnippet: 'kanban_workflow: read or set kanban column workflows',
    parameters: Type.Object({
      board: BOARD_PARAM,
      project: PROJECT_PARAM,
      column: Type.Optional(Type.String({ description: 'Column name or id; without it — list all workflows.' })),
      text: Type.Optional(Type.String({ description: 'New workflow text for the column, 1–20000 characters; read-only when omitted.' }))
    }),
    executionMode: 'sequential',
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return run(kanbanWorkflow(env(ctx), params))
    }
  })
}
