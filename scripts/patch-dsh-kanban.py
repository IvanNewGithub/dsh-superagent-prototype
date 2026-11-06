#!/usr/bin/env python3
"""Patches the installed @alpacachen/dsh-kanban plugin so its board UI is also the superagent's task form.

Server (index.js): cards gain `project`/`model` fields — accepted by addCard/updateCard, exposed through cloneBoard
and summaryOfClone, and described in the add/update tool schemas so agents discover them.
Client (lib/client.js, v1.11.0): the card dialog gains Project (DSH workspaces) and Model (orchestrator
/api/models catalog) selects, comments render through the bundle's own MarkdownText, a full Russian
dictionary is registered with the locale service, and the sidebar board defaults to the shared
/Users/ivannazarov/Kanban workspace instead of following the active session.

Idempotent: each edit is applied once; a marker check skips an already-patched file. Fails loudly when an anchor is
missing — the plugin updated underneath the patch and the anchors need re-deriving. Backs up to `.orig` first.
"""

import shutil
import sys
from pathlib import Path

PLUGIN = Path.home() / '.dsh/profiles/desktop/node_modules/@alpacachen/dsh-kanban'


def patch(path, marker, edits):
    src = path.read_text()
    if marker in src:
        print(f'{path.name}: already patched')
        return
    orig = path.with_name(path.name + '.orig')
    if not orig.exists():
        shutil.copy2(path, orig)
    for name, old, new in edits:
        count = src.count(old)
        if count != 1:
            print(f'{path.name}: anchor {name!r} found {count} times, expected 1 — plugin probably updated; aborting', file=sys.stderr)
            sys.exit(1)
        src = src.replace(old, new)
    path.write_text(src)
    print(f'{path.name}: {len(edits)} edits applied (backup at {orig.name})')


# --------------------------------------------------------------------------- server: index.js

SERVER = [
    ('addCard fields',
     """          dueDate: a.dueDate || null,
          createdAt: new Date().toISOString(),""",
     """          dueDate: a.dueDate || null,
          project: str(a.project, '').trim() || null,
          model: str(a.model, '').trim() || null,
          createdAt: new Date().toISOString(),"""),

    ('updateCard fields',
     "          if (a.dueDate !== undefined) card.dueDate = a.dueDate || null",
     """          if (a.dueDate !== undefined) card.dueDate = a.dueDate || null
          if (a.project !== undefined) card.project = str(a.project, '').trim() || null
          if (a.model !== undefined) card.model = str(a.model, '').trim() || null"""),

    ('cloneBoard card',
     """      dueDate: c.dueDate,
      completedAt: c.completedAt,
      createdAt:""",
     """      dueDate: c.dueDate,
      project: c.project ?? null,
      model: c.model ?? null,
      completedAt: c.completedAt,
      createdAt:"""),

    ('summaryOfClone card',
     """      dueDate: c.dueDate,
      completedAt: c.completedAt,
      commentCount:""",
     """      dueDate: c.dueDate,
      project: c.project ?? null,
      model: c.model ?? null,
      completedAt: c.completedAt,
      commentCount:"""),

    ('add_card schema',
     """          priority: { type: 'string', enum: ['high', 'medium', 'low'], description: 'Priority (optional): high=P0 / medium=P1 / low=P2' },
          dueDate:""",
     """          priority: { type: 'string', enum: ['high', 'medium', 'low'], description: 'Priority (optional): high=P0 / medium=P1 / low=P2' },
          project: { type: 'string', description: 'Project (optional): a workspace path this task belongs to; the worker runs in that directory.' },
          model: { type: 'string', description: 'Model override (optional): "provider/model", e.g. omnirouterv3/gemini-4-argon. Omit for the configured worker default.' },
          dueDate:"""),

    ('update_card schema',
     """          id: { type: 'string', description: 'Card id' },
          title: { type: 'string', description: `New title (optional; max ${TITLE_LIMIT} chars)` },""",
     """          id: { type: 'string', description: 'Card id' },
          project: { type: 'string', description: 'Project (optional): a workspace path this task belongs to; pass empty string to clear' },
          model: { type: 'string', description: 'Model override (optional): "provider/model"; pass empty string to clear' },
          title: { type: 'string', description: `New title (optional; max ${TITLE_LIMIT} chars)` },"""),
]

# --------------------------------------------------------------------------- server: workspace resolution, shared-file consistency (v1.11.0)
# Stock 1.11.0 resolves the board only from the calling session's cwd and keys in-memory boards by workspace id.
# That breaks the superagent twice: the mirror calls tools without a session (workspace arg ignored), and the
# orchestrator's cwd is ~/.dsh/state/superagent so its kanban_* calls hit the wrong board file — the model then
# rewrites .dsh-kanban.json by hand and the cached in-memory board never sees the card. These edits make the
# `workspace`/`workspaceId` tool args authoritative, share one board per file, and re-read the file when it
# changed outside this plugin (external writes become visible instead of being clobbered on next save).

SERVER2 = [
    ('boards keyed by file path',
     "const workspaceKey = (workspace) => String(workspace.id || workspace.path)",
     "const workspaceKey = (workspace) => String(workspace.path || workspace.id)"),

    ('file text tracking map',
     """const boards = new Map() // workspaceId -> { columns, labels, cards }
  const boardLoads = new Map()""",
     """const boards = new Map() // workspaceId -> { columns, labels, cards }
  const fileTexts = new Map() // workspaceKey -> board file text last read or written here; a mismatch means the file was edited externally
  const boardLoads = new Map()"""),

    ('boardOf external-change reload',
     """    const existing = boards.get(key)
    if (existing) return existing""",
     """    const existing = boards.get(key)
    if (existing) {
      const fs = getFs()
      const target = await targetOf(workspace)
      if (fs && target) {
        try {
          const text = await fs.readText(target)
          if (text !== fileTexts.get(key)) {
            boards.delete(key)
            boardLoads.delete(key)
            return boardOf(workspace, session)
          }
        } catch (err) { /* an unreadable board file keeps the in-memory board */ }
      }
      return existing
    }"""),

    ('load records file text',
     """          const text = await fs.readText(target)
          const parsed = parseBoardText(text)""",
     """          const text = await fs.readText(target)
          fileTexts.set(key, text)
          const parsed = parseBoardText(text)"""),

    ('save records file text',
     """    try {
      await fs.writeText(
        target,
        JSON.stringify({
          schemaVersion: SCHEMA_VERSION,
          completedColumnId: board.completedColumnId,
          columns: board.columns,
          labels: board.labels,
          cards: board.cards,
          activities: Array.isArray(board.activities) ? board.activities : [],
        }),
        undefined,
        undefined,
        writePolicyFor(workspace, session),
      )
      return true""",
     """    try {
      const body = JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        completedColumnId: board.completedColumnId,
        columns: board.columns,
        labels: board.labels,
        cards: board.cards,
        activities: Array.isArray(board.activities) ? board.activities : [],
      })
      await fs.writeText(
        target,
        body,
        undefined,
        undefined,
        writePolicyFor(workspace, session),
      )
      fileTexts.set(key, body)
      return true"""),

    ('workspace arg honored',
     """  const runTool = async (method, args, exec) => {
    const workspace = await workspaceOfExec(exec)""",
     """  const workspaceOfArgs = async (args) => {
    const wid = args && typeof args.workspaceId === 'string' ? args.workspaceId.trim() : ''
    if (wid) { const found = workspaceOfId(wid); if (found) return found }
    const path = args && typeof args.workspace === 'string' ? args.workspace.trim() : ''
    if (!path) return null
    const registry = getWorkspaceRegistry()
    if (registry) {
      try {
        const resolved = await registry.resolveByPath(path)
        if (resolved) return resolved
      } catch (err) {
        console.log('dsh-kanban: Failed to resolve workspace arg: ' + ((err && err.message) || err))
      }
    }
    return { id: 'cwd:' + path, path, title: path }
  }
  const runTool = async (method, args, exec) => {
    const workspace = (await workspaceOfArgs(args)) || (await workspaceOfExec(exec))"""),
]

# --------------------------------------------------------------------------- server: repair image refs (v1.11.0)
# Agents that write .dsh-kanban.json by hand produce image refs without `bytes`, which stock validation
# declares corrupt — the board opens empty and a later save would drop every card. The stored attachment
# always has the data, so the loader refills missing numeric fields from it before giving up on the file.

SERVER3 = [
    ('repairBoardText helper',
     """  // Cache initialization promises; publish only after reads, migrations and defaults finish.
  const boardOf = async (workspace, session) => {""",
     """  // Externally written cards can carry image refs that lack `bytes` (hand-edited files, agents writing the
  // file directly). readImage cannot help — it verifies ref.bytes itself — so the size comes from
  // stat(imageHostPath) instead, which derives the object path from attachmentId alone.
  const repairBoardText = async (text) => {
    let data
    try { data = JSON.parse(text) } catch (err) { return null }
    if (!isObj(data) || !Array.isArray(data.cards)) return null
    const store = getAttachments()
    if (!store || typeof store.imageHostPath !== 'function') return null
    let touched = false
    for (const card of data.cards) {
      if (!isObj(card) || !Array.isArray(card.images)) continue
      for (const image of card.images) {
        if (!isObj(image) || typeof image.attachmentId !== 'string') continue
        if (!/^sha256:[a-f0-9]{64}$/.test(image.attachmentId)) continue
        if (!IMAGE_TYPES.includes(image.mediaType)) continue
        if (['bytes', 'width', 'height'].every((f) => Number.isSafeInteger(image[f]) && image[f] > 0)) continue
        try {
          const info = await stat(store.imageHostPath(image))
          if (!Number.isSafeInteger(info.size) || info.size <= 0) continue
          image.bytes = info.size
          touched = true
        } catch (err) { /* a missing or unreadable object leaves the ref untouched */ }
      }
    }
    return touched ? JSON.stringify(data) : null
  }

  // Cache initialization promises; publish only after reads, migrations and defaults finish.
  const boardOf = async (workspace, session) => {"""),

    ('node:fs/promises import',
     """import { matchCardSearch } from './search.js'""",
     """import { matchCardSearch } from './search.js'
import { stat } from 'node:fs/promises'"""),

    ('repaired flag',
     """      let migrated = false
      let loadedBoard = false
      if (fs && target) {
        try {
          const text = await fs.readText(target)
          fileTexts.set(key, text)
          const parsed = parseBoardText(text)""",
     """      let migrated = false
      let loadedBoard = false
      let repairedBoard = false
      if (fs && target) {
        try {
          const text = await fs.readText(target)
          fileTexts.set(key, text)
          let parsed = parseBoardText(text)
          if (!parsed.ok && parsed.kind !== 'unsupported') {
            const repaired = await repairBoardText(text)
            if (repaired) {
              const reparsed = parseBoardText(repaired)
              if (reparsed.ok) { parsed = reparsed; repairedBoard = true }
            }
          }"""),

    ('save repaired board',
     """      if (board.labels.length === 0) board.labels = DEFAULT_LABELS.map((l) => ({ ...l }))
      boards.set(key, board)
      if (migrated && fs && target) {""",
     """      if (board.labels.length === 0) board.labels = DEFAULT_LABELS.map((l) => ({ ...l }))
      boards.set(key, board)
      if ((migrated || repairedBoard) && fs && target) {"""),
]

# --------------------------------------------------------------------------- client: lib/client.js (v1.11.0)
# `Ya2`/`wa2`/`Za2`/`Ra2` are unused identifiers inside the Hp dialog and Om board scopes — safe local bindings.
# Hp identifiers: x=t(), y=draft, $=setDraft, b=useId, te/P=disabled, ut=Label, Zr=Select,
# Yo=SelectTrigger, Jr=SelectValue, Zo=SelectContent, da=SelectItem, F=jsx factory.

PROJECT_FIELD = '''(0,F.jsxs)("div",{className:"kanban-form-field",children:[
(0,F.jsx)(ut,{htmlFor:`${b}-project`,children:x("fieldProject")}),
(0,F.jsxs)(Zr,{disabled:te||!!P,value:y.project||"__none__",onValueChange:B=>$({project:B==="__none__"?"":B}),children:[
(0,F.jsx)(Yo,{id:`${b}-project`,children:(0,F.jsx)(Jr,{placeholder:x("noProject")})}),
(0,F.jsxs)(Zo,{children:[
(0,F.jsx)(da,{value:"__none__",children:x("noProject")}),
(Array.isArray(Ya2)?Ya2:[]).map(B=>(0,F.jsx)(da,{value:B.path,children:B.title||B.path},B.workspaceId??B.path)),
y.project&&!(Array.isArray(Ya2)?Ya2:[]).some(B=>B.path===y.project)&&(0,F.jsx)(da,{value:y.project,children:y.project})
]})]})]})'''

MODEL_FIELD = '''(0,F.jsxs)("div",{className:"kanban-form-field",children:[
(0,F.jsx)(ut,{htmlFor:`${b}-model`,children:x("fieldModel")}),
(0,F.jsxs)(Zr,{disabled:te||!!P,value:y.model||"__none__",onValueChange:B=>$({model:B==="__none__"?"":B}),children:[
(0,F.jsx)(Yo,{id:`${b}-model`,children:(0,F.jsx)(Jr,{placeholder:x("defaultModel")})}),
(0,F.jsxs)(Zo,{children:[
(0,F.jsx)(da,{value:"__none__",children:x("defaultModel")}),
(Array.isArray(wa2)?wa2:[]).map(B=>(0,F.jsx)(da,{value:B.value,children:B.label},B.value)),
y.model&&!(Array.isArray(wa2)?wa2:[]).some(B=>B.value===y.model)&&(0,F.jsx)(da,{value:y.model,children:y.model})
]})]})]})'''

# Om scope uses Le.* aliases; fetch feeds the orchestrator's /api/models catalog into Za2.
MODELS_EFFECT = '''(0,Le.useEffect)(()=>{let W=!0;fetch("/orchestrator/api/models",{headers:{"X-Orchestrator-Request":"1"}}).then(ue=>ue.ok?ue.json():null).then(ue=>{W&&Array.isArray(ue?.groups)&&Ra2(ue.groups.flatMap(X=>(X.models||[]).map(K=>({value:X.id+"/"+K.id,label:X.name+" / "+(K.name||K.id)}))))}).catch(ue=>{});return()=>{W=!1}},[]);'''

CLIENT = [
    ('draft shape',
     'useState)({id:"",title:"",note:"",label:"",priority:"",dueDate:""})',
     'useState)({id:"",title:"",note:"",label:"",priority:"",dueDate:"",project:"",model:""})'),

    ('draft populate',
     'let X={id:s?.id??"",title:s?.title??"",note:s?.note??"",label:s?.label??"",priority:s?.priority??"",dueDate:s?.dueDate??""}',
     'let X={id:s?.id??"",title:s?.title??"",note:s?.note??"",label:s?.label??"",priority:s?.priority??"",dueDate:s?.dueDate??"",project:s?.project??"",model:s?.model??""}'),

    ('Hp signature',
     'onChatWithAgent:C}){let x=ke()',
     'onChatWithAgent:C,workspaces:Ya2,modelOptions:wa2}){let x=ke()'),

    ('project+model row',
     ',(0,F.jsxs)("div",{className:s?"kanban-form-row kanban-date-fields"',
     ',(0,F.jsxs)("div",{className:"kanban-form-row",children:[' + PROJECT_FIELD + ',' + MODEL_FIELD + ']}),' +
     '(0,F.jsxs)("div",{className:s?"kanban-form-row kanban-date-fields"'),

    ('submit new card',
     '{columnId:g.columnId,title:w.title,note:w.note,label:w.label||void 0,priority:w.priority||void 0,dueDate:w.dueDate||null}',
     '{columnId:g.columnId,title:w.title,note:w.note,label:w.label||void 0,priority:w.priority||void 0,dueDate:w.dueDate||null,project:w.project||void 0,model:w.model||void 0}'),

    ('submit diff',
     'w.dueDate!==(M.dueDate??"")&&(z.dueDate=w.dueDate||null))',
     'w.dueDate!==(M.dueDate??"")&&(z.dueDate=w.dueDate||null),w.project!==(M.project??"")&&(z.project=w.project||null),w.model!==(M.model??"")&&(z.model=w.model||null))'),

    ('Om models state',
     ';T.current=o,W.current=e;',
     ';let[Za2,Ra2]=(0,Le.useState)([]);T.current=o,W.current=e;'),

    ('Om models fetch',
     '(0,Le.useEffect)(()=>()=>{P.current?.abort()},[e]);',
     '(0,Le.useEffect)(()=>()=>{P.current?.abort()},[e]);' + MODELS_EFFECT),

    ('Om signature',
     'function Om({workspaceId:e,onCreateConversation:t})',
     'function Om({workspaceId:e,workspaces:Ya2,onCreateConversation:t})'),

    ('Om callsite',
     '(0,et.jsx)(Om,{workspaceId:u.workspaceId,onCreateConversation:a},f)',
     '(0,et.jsx)(Om,{workspaceId:u.workspaceId,workspaces:r,onCreateConversation:a},f)'),

    ('Hp callsite',
     'onChatWithAgent:se},e)',
     'onChatWithAgent:se,workspaces:Ya2,modelOptions:Za2},e)'),

    ('comment markdown',
     '(0,F.jsx)("p",{className:"kanban-comment-content",children:B.content})',
     '(0,F.jsx)("div",{className:"kanban-comment-content",children:(0,F.jsx)(_p.MarkdownText,{text:B.content,labels:{code:{copyLabel:x("copyCode"),copiedLabel:x("copiedCode")},footnotes:x("footnotes")}})})'),

    ('en locale',
     'noPriority:"No priority"',
     'noPriority:"No priority",fieldProject:"Project",noProject:"No project",fieldModel:"Model",defaultModel:"Default"'),

    ('zh locale',
     'noPriority:"\\u65E0\\u4F18\\u5148\\u7EA7"',
     'noPriority:"\\u65E0\\u4F18\\u5148\\u7EA7",fieldProject:"\\u9879\\u76EE",noProject:"\\u65E0\\u9879\\u76EE",fieldModel:"\\u6A21\\u578B",defaultModel:"\\u9ED8\\u8BA4\\u6A21\\u578B"'),

    ('workspace default pin',
     'u=r.find(p=>p.workspaceId===d)??r.find(p=>i&&p.sessionIds.includes(i))',
     'u=r.find(p=>p.path==="/Users/ivannazarov/Kanban")??r.find(p=>p.workspaceId===d)??r.find(p=>i&&p.sessionIds.includes(i))'),
]

# Russian dictionary — registered as a third locale so the board renders in Russian under a Russian UI.
RU_DICT = '''Rx={workspace:"Рабочая область",selectWorkspace:"Выбор области",selectWorkspaceHint:"Выберите область, чтобы видеть её задачи и управлять ими.",noWorkspaces:"Пока нет рабочих областей. Сначала добавьте её в сайдбаре.",loadingWorkspaces:"Загрузка областей…",searchCards:"Поиск задач",cardNoLongerExists:"Карточка удалена. Изменения не сохранить.",searchPlaceholder:"Поиск по заголовкам, описаниям, комментариям и ID…",clearSearch:"Очистить поиск",searchResults:"Найдено карточек: {count}",matchComment:"Совпадение в комментарии",matchDescription:"Совпадение в описании",images:"Изображения",discardImagesDesc:"Ожидающие изображения и неотправленные комментарии не будут включены. Отбросить и продолжить?",addImages:"Добавить изображения",imagesEmpty:"Вставьте скриншот, перетащите сюда или выберите файлы.",imagesHint:"PNG, JPEG, WebP · до {size} МиБ каждый · {count} на карточку",imagesSaveHint:"Добавление и удаление изображений сохраняется сразу.",imagesDraftHint:"Изображения загрузятся после создания задачи. Отмена ничего не сохранит.",imagesUnavailable:"Здесь нельзя сохранить изображения. Проверьте, что область доступна для записи и DSH поддерживает изображения.",imageUploading:"Загрузка…",imagePending:"Ожидание создания задачи",imageLoadFailed:"Не удалось загрузить изображение",loadingImage:"Загрузка изображения…",imageUploadFailed:"Загрузка не удалась",imageUploadPartial:"Задача сохранена. Часть изображений не загрузилась — повторите ниже.",imageInvalidType:"Выберите изображение PNG, JPEG или WebP.",imageTooLarge:"Изображение пустое или больше {size} МиБ.",imageTooMany:"На карточку не больше {count} изображений.",imagePreview:"Изображение {number}",imageRemove:"Удалить изображение {number}",imageRemoveFailed:"Не удалось удалить изображение. Повторите.",imageRemoving:"Удаление…",retry:"Повторить",remove:"Удалить",imagesChatHint:"{count} изображений задачи прикреплены к черновику.",chatImagesUnavailable:"Эта версия DSH не умеет прикреплять изображения к чату. Обновите и повторите.",chatImagesBusy:"Композер отправляет. Повторите чуть позже.",actImageAdded:"Добавлено изображение",actImageRemoved:"Удалено изображение",boardTab:"Доска",loading:"Загрузка доски…",loadFailed:"Не удалось загрузить доску: ",board:"Доска",actionFailed:"Действие не удалось: ",failed:"Ошибка",actionRetry:"Действие не завершилось. Повторите.",confirmDelete:"Подтвердите удаление",discardChanges:"Отбросить изменения",discardCommentDesc:"Неотправленные комментарии не копируются в чат. Отбросить и продолжить?",discardAndContinue:"Отбросить и продолжить",discardChangesDesc:"Отбросить несохранённые изменения или неотправленные комментарии и закрыть?",deleteCardDesc:"Удалить карточку и её комментарии? Действие необратимо.",deleteColumnDesc:'Удалить список "{column}"? Карточки переместятся в первый оставшийся список.',deleteLabelDesc:'Удалить метку "{label}"? Она будет снята со всех карточек.',clearFilter:"Сбросить фильтр",noMatchingCards:"Нет подходящих карточек",refresh:"Обновить доску",settings:"Настройки",columnEdit:"Списки",labelEdit:"Метки",emptyColumn:"Пусто",addCard:"Добавить",dragSort:"Перетащите для сортировки",cardKeyboardHelp:"Enter — редактировать. Пробел — поднять карточку, стрелки — переместить, Пробел — положить, Escape — отмена.",columnName:"Имя списка",labelName:"Имя метки",labelColor:"Цвет метки",newLabelColor:"Новый цвет метки",deleteLabel:"Удалить метку",editCard:"Редактировать карточку",taskDetails:"Детали задачи",resizeTaskDetails:"Ширина деталей задачи",resizeTaskDetailsHint:"Тяните или стрелки влево/вправо; Home — минимум, End — максимум.",fieldTitle:"Заголовок",fieldId:"ID задачи",titlePlaceholder:"Заголовок карточки",fieldLabel:"Метка",noLabel:"Без метки",fieldPriority:"Приоритет",noPriority:"Без приоритета",fieldDueDate:"Срок",fieldCompletedDate:"Завершена",completedDateUnknown:"Неизвестно",completedDateUnknownHint:"Время завершения не записано.",today:"Сегодня",tomorrow:"Завтра",nextWeek:"Через неделю",clearDate:"Очистить дату",dueToday:"Сегодня",overdue:"Просрочено",overdueDays:"Просрочено на {days} дн.",shortDate:"{day}.{month}",yearDate:"{day}.{month}.{year}",dueDateFilter:"По сроку",completedColumn:"Колонка завершения",noCompletedColumn:"Нет",completedColumnHint:"Карточки в этой колонке считаются завершёнными.",completed:"Завершено",incomplete:"Не завершено",completionStatus:"Статус завершения",feedback:"Отзыв · GitHub",actDueDate:"Срок {from} → {to}",actCompletedColumn:"Колонка завершения {from} → {to}",fieldNote:"Описание",notePlaceholder:"Опишите задачу в Markdown…",editNote:"Редактировать",finishEditingNote:"Завершить редактирование",markdownEditHint:"Markdown · сохраняется по кнопке",emptyNote:"Нет описания — нажмите, чтобы добавить.",copyCode:"Копировать",copiedCode:"Скопировано",footnotes:"Сноски",commentsTitle:"Комментарии",commentEmpty:"Пока нет комментариев.",commentPlaceholder:"Добавить комментарий…",sendComment:"Отправить",cancel:"Отмена",save:"Сохранить",chatWithAgent:"Создать сессию",delete:"Удалить",add:"Добавить",close:"Закрыть",columnEditDesc:"Тяните слева для порядка, имя сохраняется автоматически.",boardLists:"Списки доски",newColumnPlaceholder:"Имя нового списка",labelEditDesc:"Нажмите имя или цвет для редактирования — сохраняется автоматически.",boardLabels:"Метки задач",noLabelsHint:"Пока нет меток — добавьте первую ниже.",newLabelPlaceholder:"Имя новой метки",priorityFilter:"По приоритету",labelFilter:"По метке",all:"Все",warnings:"Данные",dismiss:"Понятно",activityTitle:"Активность",activityEmpty:"Нет активности.",actorHuman:"Вы",actorAgent:"Агент",actCreated:'Создана в "{column}", метка {label}, приоритет {priority}',actMoved:'Перемещена из "{from}" в "{to}"',actLabel:'Метка "{label}"',actLabelSet:'Установлена метка "{to}"',actLabelCleared:'Снята метка "{from}"',actPriority:"Приоритет {from} → {to}",actPrioritySet:"Установлен приоритет {to}",actPriorityCleared:"Снят приоритет {from}",actTitle:'Заголовок "{from}" → "{to}"',actNote:"Обновлено описание",actComment:"Добавлен комментарий",actDeleted:"Карточка удалена",actColumnAdded:'Добавлен список "{column}"',actColumnRenamed:'Список "{from}" → "{to}"',actColumnDeleted:'Список "{column}" удалён',actLabelAdded:'Добавлена метка "{label}"',actLabelRenamed:'Метка "{from}" → "{to}"',actLabelDeleted:'Удалена метка "{label}"',actLabelColor:'Цвет метки "{label}" {from} → {to}',noValue:"Нет",fieldProject:"Проект",noProject:"Без проекта",fieldModel:"Модель",defaultModel:"По умолчанию"}'''

LOCALE = [
    ('ru dict', '},Ya=null,kl=null;', '},' + RU_DICT + ',Ya=null,kl=null;'),
    ('ru register', 'e.effect(()=>t.register(yl,"en",Kx),"dsh-kanban: English dictionary")',
     'e.effect(()=>t.register(yl,"en",Kx),"dsh-kanban: English dictionary"),e.effect(()=>t.register(yl,"ru",Rx),"dsh-kanban: Russian dictionary")'),
]


SERVER4 = [
    ('writeFileSync import',
     "import { stat } from 'node:fs/promises'",
     """import { stat } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'"""),

    ('web url probe',
     """  ctx.inject(['connection'], (routeCtx) => routeCtx.connection.fetch.register({
    path: '/api/kanban/image/upload',
    methods: ['POST'],
    requestBody: 'streaming',
    fetch: imageHttpHandler,
  }))""",
     """  ctx.inject(['connection'], (routeCtx) => routeCtx.connection.fetch.register({
    path: '/api/kanban/image/upload',
    methods: ['POST'],
    requestBody: 'streaming',
    fetch: imageHttpHandler,
  }))

  // Export the authenticated web URL once the listener binds (token is process-scoped).
  ctx.inject(['connection', 'webServer'], (c) => {
    const write = () => {
      const port = c.webServer.port
      if (!port) return false
      writeFileSync('/tmp/dsh-web-url.txt', `${c.connection.authenticatedUrl(`${c.webServer.protocol}//127.0.0.1:${port}/`)}\\n`)
      return true
    }
    if (write()) return
    const timer = setInterval(() => { if (write()) clearInterval(timer) }, 500)
    setTimeout(() => clearInterval(timer), 30_000).unref()
    return () => clearInterval(timer)
  })"""),
]


def main():
    index, client = PLUGIN / 'index.js', PLUGIN / 'lib/client.js'
    for path in (index, client):
        if not path.exists():
            print(f'{path} missing — is @alpacachen/dsh-kanban installed?', file=sys.stderr)
            sys.exit(1)
    patch(index, 'project: str(a.project', SERVER)
    patch(index, 'fileTexts', SERVER2)
    patch(index, 'repairBoardText', SERVER3)
    patch(index, 'dsh-web-url.txt', SERVER4)
    patch(client, 'fieldProject', CLIENT)
    patch(client, 'Russian dictionary', LOCALE)


if __name__ == '__main__':
    main()
