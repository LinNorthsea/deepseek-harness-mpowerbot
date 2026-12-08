/**
 * Safe, read-only-source, append-only incremental importer of historical chat workspaces,
 * sessions, and attachments from a legacy DSH_HOME (default `~/.dsh`) into the isolated
 * mPowerBot DSH_HOME (`~/.dsh-mpowerbot`).
 *
 * Strictly NEVER modifies the source directory, NEVER overwrites existing target sessions,
 * and NEVER copies `profiles/`, `.credentials.yaml`, `gateway/`, `personal-knowledge/`,
 * or `dingpan-models/`.
 */
'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

function normPathKey(p, platform = process.platform) {
  const resolved = path.resolve(String(p || ''))
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isInternalPipelineWorkspace(ws) {
  if (!ws || typeof ws !== 'object') return true
  const wsPath = String(ws.path || '')
  const title = String(ws.title || '')
  if (/[/\\]personal-knowledge[/\\](pipeline|workspace)(?:[/\\]|$)/i.test(wsPath)) return true
  if (title === '助手业务任务') return true
  return false
}

function isInternalSessionFolderName(dirName) {
  return /-personal-knowledge-(?:pipeline|workspace)(?:-|--|$)/i.test(String(dirName || ''))
}

function readWorkspaceJsonSafe(dshHome) {
  const file = path.join(dshHome, 'storages', 'workspace.json')
  if (!fs.existsSync(file)) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${crypto.randomUUID().slice(0, 8)}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, filePath)
}

function listSessionEntries(dshHome) {
  const sessionsRoot = path.join(dshHome, 'sessions')
  const entries = []
  if (!fs.existsSync(sessionsRoot)) return entries
  for (const wsDir of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!wsDir.isDirectory()) continue
    if (isInternalSessionFolderName(wsDir.name)) continue
    const wsAbs = path.join(sessionsRoot, wsDir.name)
    for (const sess of fs.readdirSync(wsAbs, { withFileTypes: true })) {
      if (!sess.name.startsWith('session-')) continue
      entries.push({
        wsDirName: wsDir.name,
        sessionId: sess.name,
        isDirectory: sess.isDirectory(),
        srcPath: path.join(wsAbs, sess.name),
      })
    }
  }
  return entries
}

function copyTreeMissingOnly(srcDir, dstDir) {
  let copiedFiles = 0
  if (!fs.existsSync(srcDir)) return copiedFiles
  fs.mkdirSync(dstDir, { recursive: true })
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name)
    const dst = path.join(dstDir, entry.name)
    if (entry.isDirectory()) {
      copiedFiles += copyTreeMissingOnly(src, dst)
    } else if (entry.isFile() && !fs.existsSync(dst)) {
      fs.copyFileSync(src, dst)
      copiedFiles += 1
    }
  }
  return copiedFiles
}

function inspectLegacyDshSessions(sourceDshHome, targetDshHome, { platform = process.platform } = {}) {
  const src = sourceDshHome ? path.resolve(sourceDshHome) : ''
  const dst = targetDshHome ? path.resolve(targetDshHome) : ''
  if (!src || !dst || normPathKey(src, platform) === normPathKey(dst, platform)) {
    return {
      available: false,
      reason: 'same_or_missing_path',
      sourceDshHome: src,
      targetDshHome: dst,
      totalWorkspaces: 0,
      newWorkspaces: 0,
      totalSessions: 0,
      newSessions: 0,
      skippedExistingSessions: 0,
      internalSkippedWorkspaces: 0,
    }
  }
  if (!fs.existsSync(src)) {
    return {
      available: false,
      reason: 'source_not_found',
      sourceDshHome: src,
      targetDshHome: dst,
      totalWorkspaces: 0,
      newWorkspaces: 0,
      totalSessions: 0,
      newSessions: 0,
      skippedExistingSessions: 0,
      internalSkippedWorkspaces: 0,
    }
  }

  const srcWsDoc = readWorkspaceJsonSafe(src)
  const dstWsDoc = readWorkspaceJsonSafe(dst)
  const srcTables = srcWsDoc?.tables?.workspaces && typeof srcWsDoc.tables.workspaces === 'object'
    ? srcWsDoc.tables.workspaces
    : {}
  const dstTables = dstWsDoc?.tables?.workspaces && typeof dstWsDoc.tables.workspaces === 'object'
    ? dstWsDoc.tables.workspaces
    : {}

  const dstPaths = new Set(
    Object.values(dstTables)
      .filter(ws => ws && typeof ws.path === 'string' && ws.path)
      .map(ws => normPathKey(ws.path, platform)),
  )

  let totalWorkspaces = 0
  let newWorkspaces = 0
  let internalSkippedWorkspaces = 0
  for (const ws of Object.values(srcTables)) {
    if (isInternalPipelineWorkspace(ws)) {
      internalSkippedWorkspaces += 1
      continue
    }
    totalWorkspaces += 1
    if (ws.path && !dstPaths.has(normPathKey(ws.path, platform))) {
      newWorkspaces += 1
    }
  }

  const srcSessions = listSessionEntries(src)
  let newSessions = 0
  let skippedExistingSessions = 0
  for (const entry of srcSessions) {
    const dstPath = path.join(dst, 'sessions', entry.wsDirName, entry.sessionId)
    if (fs.existsSync(dstPath)) skippedExistingSessions += 1
    else newSessions += 1
  }

  return {
    available: totalWorkspaces > 0 || srcSessions.length > 0,
    reason: (totalWorkspaces > 0 || srcSessions.length > 0) ? 'ready' : 'empty',
    sourceDshHome: src,
    targetDshHome: dst,
    totalWorkspaces,
    newWorkspaces,
    totalSessions: srcSessions.length,
    newSessions,
    skippedExistingSessions,
    internalSkippedWorkspaces,
  }
}

function importLegacyDshSessions(sourceDshHome, targetDshHome, { platform = process.platform } = {}) {
  const src = path.resolve(sourceDshHome)
  const dst = path.resolve(targetDshHome)
  if (normPathKey(src, platform) === normPathKey(dst, platform)) {
    throw new Error('源目录与当前隔离数据目录相同，无需导入。')
  }
  if (!fs.existsSync(src)) {
    throw new Error(`未找到原 DSH 数据目录：${src}`)
  }

  // 1) Merge storages/workspace.json (append-only, skip internal mPowerBot pipeline workspaces)
  const srcWsDoc = readWorkspaceJsonSafe(src)
  const existingDstDoc = readWorkspaceJsonSafe(dst)
  const dstDoc = existingDstDoc
    ? JSON.parse(JSON.stringify(existingDstDoc))
    : {
        unit: { name: 'workspace', version: 2 },
        global: {
          initialized: true,
          defaultWorkspaceId: null,
          workspaceIds: [],
          archivedSessionIds: [],
          pinnedSessionIds: [],
        },
        tables: { workspaces: {} },
      }
  dstDoc.unit ??= { name: 'workspace', version: 2 }
  dstDoc.global ??= { initialized: true, defaultWorkspaceId: null, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] }
  dstDoc.global.workspaceIds = Array.isArray(dstDoc.global.workspaceIds) ? dstDoc.global.workspaceIds : []
  dstDoc.global.archivedSessionIds = Array.isArray(dstDoc.global.archivedSessionIds) ? dstDoc.global.archivedSessionIds : []
  dstDoc.global.pinnedSessionIds = Array.isArray(dstDoc.global.pinnedSessionIds) ? dstDoc.global.pinnedSessionIds : []
  dstDoc.tables ??= {}
  dstDoc.tables.workspaces = dstDoc.tables.workspaces && typeof dstDoc.tables.workspaces === 'object' ? dstDoc.tables.workspaces : {}

  const dstIdByPath = new Map()
  for (const [id, ws] of Object.entries(dstDoc.tables.workspaces)) {
    if (ws && typeof ws.path === 'string' && ws.path) {
      dstIdByPath.set(normPathKey(ws.path, platform), id)
    }
  }

  let importedWorkspaces = 0
  const importedSessionIdSet = new Set()
  const srcWorkspaces = srcWsDoc?.tables?.workspaces && typeof srcWsDoc.tables.workspaces === 'object'
    ? srcWsDoc.tables.workspaces
    : {}
  const srcOrder = Array.isArray(srcWsDoc?.global?.workspaceIds)
    ? [...new Set([...srcWsDoc.global.workspaceIds, ...Object.keys(srcWorkspaces)])]
    : Object.keys(srcWorkspaces)

  for (const srcId of srcOrder) {
    const ws = srcWorkspaces[srcId]
    if (!ws || isInternalPipelineWorkspace(ws)) continue
    const wsPath = typeof ws.path === 'string' ? ws.path : ''
    const pathKey = wsPath ? normPathKey(wsPath, platform) : ''
    const srcSessionIds = Array.isArray(ws.sessionIds) ? ws.sessionIds.filter(s => typeof s === 'string' && s) : []
    for (const sid of srcSessionIds) importedSessionIdSet.add(sid)

    if (pathKey && dstIdByPath.has(pathKey)) {
      const targetId = dstIdByPath.get(pathKey)
      const targetWs = dstDoc.tables.workspaces[targetId]
      targetWs.sessionIds = Array.isArray(targetWs.sessionIds) ? targetWs.sessionIds : []
      for (const sid of srcSessionIds) {
        if (!targetWs.sessionIds.includes(sid)) targetWs.sessionIds.push(sid)
      }
      if (!dstDoc.global.workspaceIds.includes(targetId)) dstDoc.global.workspaceIds.push(targetId)
    } else {
      const targetId = dstDoc.tables.workspaces[srcId] ? crypto.randomUUID() : srcId
      dstDoc.tables.workspaces[targetId] = {
        ...ws,
        sessionIds: [...new Set(srcSessionIds)],
      }
      if (!dstDoc.global.workspaceIds.includes(targetId)) dstDoc.global.workspaceIds.push(targetId)
      if (pathKey) dstIdByPath.set(pathKey, targetId)
      if (!dstDoc.global.defaultWorkspaceId) dstDoc.global.defaultWorkspaceId = targetId
      importedWorkspaces += 1
    }
  }

  const srcArchived = Array.isArray(srcWsDoc?.global?.archivedSessionIds) ? srcWsDoc.global.archivedSessionIds : []
  for (const sid of srcArchived) {
    if (importedSessionIdSet.has(sid) && !dstDoc.global.archivedSessionIds.includes(sid)) {
      dstDoc.global.archivedSessionIds.push(sid)
    }
  }
  const srcPinned = Array.isArray(srcWsDoc?.global?.pinnedSessionIds) ? srcWsDoc.global.pinnedSessionIds : []
  for (const sid of srcPinned) {
    if (importedSessionIdSet.has(sid) && !dstDoc.global.pinnedSessionIds.includes(sid)) {
      dstDoc.global.pinnedSessionIds.push(sid)
    }
  }

  // 2) Copy missing session directories (NEVER overwrite existing sessions in target)
  const srcSessions = listSessionEntries(src)
  let importedSessions = 0
  let skippedSessions = 0
  for (const entry of srcSessions) {
    const dstSessionPath = path.join(dst, 'sessions', entry.wsDirName, entry.sessionId)
    if (fs.existsSync(dstSessionPath)) {
      skippedSessions += 1
      continue
    }
    fs.mkdirSync(path.dirname(dstSessionPath), { recursive: true })
    fs.cpSync(entry.srcPath, dstSessionPath, { recursive: true, force: false, errorOnExist: false })
    importedSessions += 1
  }

  // 3) Incrementally copy missing attachment files under attachments/v1
  const copiedAttachments = copyTreeMissingOnly(
    path.join(src, 'attachments', 'v1'),
    path.join(dst, 'attachments', 'v1'),
  )

  if (srcWsDoc || importedWorkspaces > 0 || importedSessions > 0) {
    writeJsonAtomic(path.join(dst, 'storages', 'workspace.json'), dstDoc)
  }

  return {
    ok: true,
    sourceDshHome: src,
    targetDshHome: dst,
    importedWorkspaces,
    importedSessions,
    skippedSessions,
    copiedAttachments,
  }
}

module.exports = {
  inspectLegacyDshSessions,
  importLegacyDshSessions,
  isInternalPipelineWorkspace,
}
