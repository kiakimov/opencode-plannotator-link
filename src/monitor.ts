import type { OpenCodeClient, OpenCodeEvent, SessionInfo } from "@opencode/client"
import { groupPlans, noticeURL, type Notice, type Plan } from "./plans.ts"

/** Only reads are exposed: monitoring cannot wake, steer, or interrupt a session. */
export interface ReadClient {
  session: Pick<OpenCodeClient["session"], "get" | "list"> & {
    inbox: Pick<OpenCodeClient["session"]["inbox"], "list">
  }
  message: Pick<OpenCodeClient["message"], "list">
}

export interface PlanState {
  plans: Plan[]
  /** Pending recovery and live notices may notify; reading delivered history must stay quiet. */
  ready: Plan[]
  /** Only notices still in the inbox may bypass historical reconstruction. */
  pending: Plan[]
  roots: ReadonlyMap<string, string>
  titles: ReadonlyMap<string, string>
  loading: boolean
  error?: string
}

interface Options {
  client(): ReadClient
  listen(handler: (event: OpenCodeEvent) => void): () => void
  publish(state: PlanState): void
}

type Update = { type: "notice"; notice: Notice } | { type: "cancel"; sessionID: string; id: string }

/** One server's open session families, rebuilt from public APIs after reconnects. */
export class PlanMonitor {
  private watched: string[] = []
  private sessions = new Map<string, SessionInfo>()
  private notices = new Map<string, Notice>()
  private ready = new Map<string, Notice>()
  private pending = new Map<string, Notice>()
  private roots = new Map<string, string>()
  private active?: { controller: AbortController; updates: Update[]; pendingUpdates: Update[]; members: Set<string>; renamed: Map<string, string> }
  private stopped = false
  private scheduled = false
  private loading = false
  private error?: string
  private readonly unlisten: () => void
  private readonly options: Options

  constructor(options: Options) {
    this.options = options
    this.unlisten = options.listen((event) => this.event(event))
  }

  watch(ids: string[]) {
    const next = [...new Set(ids)].sort()
    if (JSON.stringify(next) === JSON.stringify(this.watched)) return
    this.watched = next
    void this.refresh()
  }

  async refresh(): Promise<void> {
    if (this.stopped) return
    this.active?.controller.abort()
    const run = {
      controller: new AbortController(), updates: [] as Update[],
      pendingUpdates: [] as Update[],
      members: new Set(this.watched), renamed: new Map<string, string>(),
    }
    this.active = run
    this.loading = true
    this.publish()
    const request = { signal: run.controller.signal }
    const sessions = new Map<string, SessionInfo>()
    const roots = new Map<string, string>()
    const notices = new Map<string, Notice>()
    const ready = new Map<string, Notice>()
    const pendingNotices = new Map<string, Notice>()
    const errors = new Map<string, string>()
    const failed = (id: string, error: unknown) => {
      request.signal.throwIfAborted()
      errors.set(id, error instanceof Error ? error.message : "Could not read this session.")
    }

    try {
      const get = async (id: string) => {
        const cached = sessions.get(id)
        if (cached) return cached
        const info = await this.options.client().session.get({ sessionID: id }, request)
        sessions.set(id, info)
        run.members.add(id)
        return info
      }

      const rootIDs = new Set<string>()
      for (const id of this.watched) {
        try {
          let info = await get(id)
          const seen = new Set([id])
          while (info.parentID) {
            if (seen.has(info.parentID)) throw new Error("Session ancestry contains a cycle.")
            seen.add(info.parentID)
            info = await get(info.parentID)
          }
          rootIDs.add(info.id)
        } catch (error) {
          failed(id, error)
        }
      }

      const queue = [...rootIDs]
      const visited = new Set<string>()
      for (const id of queue) {
        if (visited.has(id)) continue
        visited.add(id)
        try {
          let cursor: string | null | undefined
          do {
            const page = await this.options.client().session.list(
              cursor ? { cursor, limit: 100 } : { parentID: id, limit: 100 },
              request,
            )
            for (const child of page.data) {
              sessions.set(child.id, child)
              run.members.add(child.id)
              if (!visited.has(child.id)) queue.push(child.id)
            }
            cursor = page.cursor.next
          } while (cursor)
        } catch (error) {
          failed(id, error)
        }
      }

      for (const id of sessions.keys()) {
        try {
          let info = sessions.get(id)
          const seen = new Set([id])
          while (info?.parentID) {
            if (seen.has(info.parentID)) throw new Error("Session ancestry contains a cycle.")
            seen.add(info.parentID)
            info = sessions.get(info.parentID)
          }
          if (info && rootIDs.has(info.id)) roots.set(id, info.id)
        } catch (error) {
          failed(id, error)
        }
      }

      if (this.stopped || this.active !== run) return
      for (const [id, title] of run.renamed) this.rename(sessions, id, title)
      this.sessions = sessions
      this.roots = roots
      for (const update of run.updates) {
        this.apply(this.notices, update)
        this.apply(this.ready, update)
      }
      for (const update of run.pendingUpdates) this.apply(this.pending, update)
      this.publish()

      // shortcut: family reads are sequential; bound concurrency if large families make refresh slow.
      for (const id of roots.keys()) {
        try {
          // Inbox first, then history: promotion between reads cannot fall into a gap.
          const pending = await this.options.client().session.inbox.list({ sessionID: id }, request)
          for (const item of pending) {
            if (item.type === "synthetic") {
              this.add(notices, id, item.id, item.payload.text, item.time.created)
              this.add(ready, id, item.id, item.payload.text, item.time.created)
              this.add(pendingNotices, id, item.id, item.payload.text, item.time.created)
            }
          }
          let cursor: string | null | undefined
          do {
            const page = await this.options.client().message.list(
              { sessionID: id, type: "synthetic", cursor: cursor ?? undefined, limit: 100 },
              request,
            )
            for (const message of page.data) {
              if (message.type === "synthetic") {
                this.add(notices, id, message.id, message.text, message.time.created)
              }
            }
            cursor = page.cursor.next
          } while (cursor)
        } catch (error) {
          failed(id, error)
          for (const [key, notice] of this.notices) {
            if (notice.sessionID === id && !notices.has(key)) notices.set(key, notice)
          }
          for (const [key, notice] of this.ready) {
            if (notice.sessionID === id && !ready.has(key)) ready.set(key, notice)
          }
          for (const [key, notice] of this.pending) {
            if (notice.sessionID === id && !pendingNotices.has(key)) pendingNotices.set(key, notice)
          }
        }
      }

      if (this.stopped || this.active !== run) return
      // Events received after the snapshot started win over its older rows.
      for (const update of run.updates) {
        this.apply(notices, update)
        this.apply(ready, update)
      }
      for (const update of run.pendingUpdates) this.apply(pendingNotices, update)
      for (const [id, title] of run.renamed) this.rename(sessions, id, title)
      this.sessions = sessions
      this.roots = roots
      this.notices = notices
      this.ready = ready
      this.pending = pendingNotices
      this.error = [...errors].map(([id, message]) => `${id}: ${message}`).join("; ") || undefined
    } catch (error) {
      if (this.stopped || this.active !== run) return
      this.error = error instanceof Error ? error.message : "Could not read Plannotator plans."
    } finally {
      if (!this.stopped && this.active === run) {
        this.active = undefined
        this.loading = false
        this.publish()
      }
    }
  }

  dispose() {
    this.stopped = true
    this.active?.controller.abort()
    this.unlisten()
  }

  private add(target: Map<string, Notice>, sessionID: string, id: string, text: string, created: number) {
    const url = noticeURL(text)
    if (url) target.set(JSON.stringify([sessionID, id]), { sessionID, id, url, created })
  }

  private apply(target: Map<string, Notice>, update: Update) {
    const sessionID = update.type === "notice" ? update.notice.sessionID : update.sessionID
    const id = update.type === "notice" ? update.notice.id : update.id
    const key = JSON.stringify([sessionID, id])
    if (update.type === "notice") target.set(key, update.notice)
    else target.delete(key)
  }

  private rename(sessions: Map<string, SessionInfo>, id: string, title: string) {
    const info = sessions.get(id)
    if (info) sessions.set(id, { ...info, title })
  }

  private schedule() {
    if (this.scheduled || this.stopped) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      if (!this.stopped) void this.refresh()
    })
  }

  private event(event: OpenCodeEvent) {
    if (this.stopped) return
    if (event.type === "session.inbox.delivered") {
      const update = { type: "cancel", sessionID: event.data.sessionID, id: event.data.inboxID } as const
      this.active?.pendingUpdates.push(update)
      this.apply(this.pending, update)
      if (this.roots.has(event.data.sessionID)) this.publish()
      return
    }
    let update: Update | undefined
    if (event.type === "session.inbox.enqueued" && event.data.item.type === "synthetic") {
      const url = noticeURL(event.data.item.payload.text)
      if (url) {
        update = {
          type: "notice",
          notice: { sessionID: event.data.sessionID, id: event.data.inboxID, url, created: event.created },
        }
      }
    } else if (event.type === "session.synthetic") {
      const url = noticeURL(event.data.text)
      if (url) {
        update = {
          type: "notice",
          notice: { sessionID: event.data.sessionID, id: event.id, url, created: event.created },
        }
      }
    } else if (event.type === "session.inbox.cancelled") {
      update = { type: "cancel", sessionID: event.data.sessionID, id: event.data.inboxID }
    } else if (event.type === "session.renamed") {
      this.active?.renamed.set(event.data.sessionID, event.data.title)
      this.rename(this.sessions, event.data.sessionID, event.data.title)
      this.publish()
    } else if (event.type === "session.created") {
      if (event.data.parentID && (this.roots.has(event.data.parentID) || this.active?.members.has(event.data.parentID))) {
        this.schedule()
      }
    } else if (event.type === "session.deleted") {
      if (this.sessions.has(event.data.sessionID)) {
        const removed = new Set([event.data.sessionID])
        for (const id of removed) {
          for (const info of this.sessions.values()) {
            if (info.parentID === id) removed.add(info.id)
          }
        }
        for (const id of removed) {
          this.roots.delete(id)
          this.sessions.delete(id)
        }
        for (const collection of [this.notices, this.ready, this.pending]) {
          for (const [key, notice] of collection) {
            if (removed.has(notice.sessionID)) collection.delete(key)
          }
        }
        this.publish()
        this.schedule()
      }
    }

    if (!update) return
    const sessionID = update.type === "notice" ? update.notice.sessionID : update.sessionID
    this.active?.updates.push(update)
    const isPending = event.type === "session.inbox.enqueued" || event.type === "session.inbox.cancelled"
    if (isPending) this.active?.pendingUpdates.push(update)
    if (this.roots.has(sessionID)) {
      this.apply(this.notices, update)
      this.apply(this.ready, update)
      if (isPending) this.apply(this.pending, update)
      this.publish()
    } else if (update.type === "notice" && this.watched.length && !this.active?.members.has(sessionID)) {
      // A child can announce its URL before its creation event reaches this window.
      this.schedule()
    }
  }

  private publish() {
    const titles = new Map<string, string>()
    for (const info of this.sessions.values()) {
      const title = info.title?.trim()
      if (title) titles.set(info.id, title)
    }
    this.options.publish({
      plans: groupPlans(this.notices.values(), this.roots),
      ready: groupPlans(this.ready.values(), this.roots),
      pending: groupPlans(this.pending.values(), this.roots),
      roots: new Map(this.roots),
      titles,
      loading: this.loading,
      error: this.error,
    })
  }
}
