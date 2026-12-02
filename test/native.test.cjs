"use strict"

const assert = require("node:assert/strict")
const { execFileSync } = require("node:child_process")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { test } = require("node:test")
const { DatabaseSync } = require(process.env.DOLTLITE_TEST_PACKAGE || "../index")

function sqliteError(run, errcode, operation) {
  assert.throws(run, error => {
    assert.equal(error.code, "ERR_SQLITE_ERROR")
    assert.equal(error.errcode, errcode)
    assert.equal(typeof error.errstr, "string")
    assert.equal(error.operation, operation)
    return true
  })
}

function withDirectory(run) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "doltlite-native-")))
  try {
    run(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test("preserves extended SQLite errors through exec and every statement entry point", () => {
  const db = new DatabaseSync(":memory:")
  try {
    db.exec(`CREATE TABLE t(id TEXT PRIMARY KEY, name TEXT UNIQUE, required TEXT NOT NULL);
             INSERT INTO t VALUES ('one','first','yes')`)
    const insert = "INSERT INTO t VALUES (?, ?, ?) RETURNING id"
    sqliteError(() => db.exec("INSERT INTO t VALUES ('one','second','yes')"), 1555, "exec")
    sqliteError(() => db.exec("INSERT INTO t VALUES ('two','first','yes')"), 2067, "exec")
    sqliteError(() => db.exec("INSERT INTO t VALUES ('two','second',NULL)"), 1299, "exec")
    sqliteError(() => db.prepare("SELECT * FROM missing_table"), 1, "prepare")

    for (const method of ["run", "get", "all", "iterate"]) {
      const stmt = db.prepare(insert)
      const result = (...params) => {
        const value = stmt[method](...params)
        return method === "iterate" ? [...value] : value
      }
      sqliteError(() => result("one", "second", "yes"), 1555, method)
      sqliteError(() => result("one", "second", "yes"), 1555, method)
      result(method, method, "yes")
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM t WHERE id = ?").get(method).n, 1)
    }
    sqliteError(() => db.doltCheckout("no-such-branch"), 1, "SELECT dolt_checkout(?)")
  } finally {
    db.close()
  }
})

test("distinguishes ordinary writer contention from a stale read snapshot", () => {
  withDirectory(dir => {
    const filename = path.join(dir, "db")
    const reader = new DatabaseSync(filename)
    const writer = new DatabaseSync(filename)
    try {
      reader.exec("PRAGMA busy_timeout=0; CREATE TABLE t(id INTEGER PRIMARY KEY, v INT); INSERT INTO t VALUES (1,0)")
      writer.exec("PRAGMA busy_timeout=0")
      reader.exec("BEGIN IMMEDIATE")
      sqliteError(() => writer.exec("UPDATE t SET v=1"), 5, "exec")
      reader.exec("ROLLBACK; BEGIN")
      reader.prepare("SELECT * FROM t").all()
      writer.exec("UPDATE t SET v=1")
      sqliteError(() => reader.prepare("UPDATE t SET v=2").run(), 517, "run")
      reader.exec("ROLLBACK")
    } finally {
      reader.close()
      writer.close()
    }
  })
})

test("reports native failures from both database open paths", () => {
  withDirectory(dir => {
    const filename = path.join(dir, "missing", "db")
    sqliteError(() => new DatabaseSync(filename), 14, "open")
    const db = new DatabaseSync(filename, { open: false })
    sqliteError(() => db.open(filename), 14, "open")
    assert.equal(db.isOpen, false)
  })
})

test("close releases the database files and invalidates surviving statements and iterators", () => {
  withDirectory(dir => {
    const filename = path.join(dir, "db")
    const db = new DatabaseSync(filename)
    try {
      db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1),(2)")
      const stmt = db.prepare("SELECT id FROM t ORDER BY id")
      const iter = stmt.iterate()
      assert.equal(iter.next().value.id, 1)
      db.close()
      assert.equal(db.isOpen, false)
      if (process.platform === "win32") {
        for (const file of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, file))
      } else if (process.platform === "darwin") {
        const files = execFileSync("/usr/sbin/lsof", ["-a", "-p", String(process.pid), "-Fn"], { encoding: "utf8" })
        assert.ok(!files.includes(dir + path.sep), files.split("\n").filter(line => line.includes(dir)).join("\n"))
      } else if (process.platform === "linux") {
        const files = fs.readdirSync("/proc/self/fd").flatMap(fd => {
          try {
            return [fs.readlinkSync(`/proc/self/fd/${fd}`)]
          } catch (error) {
            if (error.code !== "ENOENT") throw error
            return []
          }
        })
        assert.deepEqual(files.filter(file => file.startsWith(dir + path.sep)), [])
      }
      assert.throws(() => iter.next(), /finalised/)
      db.open(filename)
      assert.throws(() => stmt.get(), /finalised/)
      assert.equal(db.prepare("SELECT 42 AS n").get().n, 42)
    } finally {
      db.close()
    }
  })
})

test("a surviving statement remains usable after its database wrapper is collected", async () => {
  const stmt = new DatabaseSync(":memory:").prepare("SELECT 42 AS n")
  await new Promise(resolve => setImmediate(resolve))
  if (globalThis.Bun) globalThis.Bun.gc(true)
  else globalThis.gc?.()
  assert.equal(stmt.get().n, 42)
})

test("a binding getter cannot close a connection while the statement is running", () => {
  const db = new DatabaseSync(":memory:")
  try {
    const stmt = db.prepare("SELECT $n AS n")
    const row = stmt.get({
      get $n() {
        assert.throws(() => db.close(), /statement is executing/)
        return 42
      },
    })
    assert.equal(row.n, 42)
  } finally {
    db.close()
  }
})

test("includes vec1 and SQLite math functions and accepts typed array BLOBs", () => {
  const db = new DatabaseSync(":memory:")
  try {
    const zero = new Uint8Array(new Float32Array([0, 0]).buffer)
    const buffer = new Float32Array([999, 3, 4]).buffer
    const point = new Uint8Array(buffer, 4)
    assert.equal(db.prepare("SELECT sqrt(vec1_l2_distance(?,?)) AS distance").get(zero, point).distance, 5)
    assert.ok(Math.abs(db.prepare("SELECT vec1_cos_distance(?,?) AS distance").get(point, point).distance) < 1e-6)
    assert.equal(db.prepare("SELECT hex(?) AS value").get(new DataView(buffer, 4)).value,
                 Buffer.from(point).toString("hex").toUpperCase())
    assert.equal(db.prepare("SELECT typeof(?) AS type").get(new Uint8Array()).type, "blob")
  } finally {
    db.close()
  }
})

test("function registers JavaScript scalar functions, as node:sqlite does", () => {
  const db = new DatabaseSync(":memory:")
  try {
    db.function("add2", (a, b) => a + b)
    db.function("re", { deterministic: true }, (pattern, value) =>
      value === null ? null : new RegExp(pattern).test(value) ? 1 : 0)
    db.function("lower_u", value => (value === null ? null : String(value).toLowerCase()))
    db.function("count_args", { varargs: true }, (...args) => args.length)
    db.function("echo", v => v)
    db.function("big", { useBigIntArguments: true }, v => typeof v)
    db.createFunction("legacy", () => "yes")
    assert.equal(db.prepare("SELECT add2(2, 3) AS v").get().v, 5)
    assert.equal(db.prepare("SELECT re('^a.c$', 'abc') AS v").get().v, 1)
    assert.equal(db.prepare("SELECT re('^a.c$', NULL) AS v").get().v, null)
    assert.equal(db.prepare("SELECT lower_u('ÄÖÜ ΣΑΣ') AS v").get().v, "äöü σας")
    assert.equal(db.prepare("SELECT count_args(1, 'x', NULL, 4.5) AS v").get().v, 4)
    assert.equal(db.prepare("SELECT typeof(echo(1.5)) AS t, typeof(echo(2)) AS i").get().t, "real")
    assert.equal(db.prepare("SELECT typeof(echo(2)) AS i").get().i, "integer")
    assert.deepEqual([...db.prepare("SELECT echo(x'0102') AS v").get().v], [1, 2])
    assert.equal(db.prepare("SELECT big(7) AS v").get().v, "bigint")
    assert.equal(db.prepare("SELECT legacy() AS v").get().v, "yes")
    assert.throws(() => db.prepare("SELECT add2(1) AS v"), /wrong number of arguments/)
  } finally {
    db.close()
  }
})

test("an error a function throws fails the statement with its message", () => {
  const db = new DatabaseSync(":memory:")
  try {
    db.function("boom", () => { throw new Error("srd: cancelled") })
    db.exec("CREATE TABLE t(x); INSERT INTO t VALUES (1), (2)")
    assert.throws(() => db.prepare("SELECT x FROM t WHERE boom() = 1").all(), /srd: cancelled/)
    assert.equal(db.prepare("SELECT count(*) AS n FROM t").get().n, 2)
  } finally {
    db.close()
  }
})

test("setInterruptFlag stops a running statement from another thread", async () => {
  const { Worker } = require("node:worker_threads")
  const flag = new Int32Array(new SharedArrayBuffer(4))
  const source = `
    const { parentPort, workerData } = require("node:worker_threads")
    const { DatabaseSync } = require(workerData.pkg)
    const db = new DatabaseSync(":memory:")
    db.setInterruptFlag(workerData.flag)
    parentPort.postMessage("start")
    const started = Date.now()
    try {
      db.prepare("WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c) SELECT count(*) FROM c").get()
      parentPort.postMessage({ finished: true })
    } catch (e) {
      Atomics.store(workerData.flag, 0, 0)
      const after = db.prepare("SELECT 41 + 1 AS v").get().v
      parentPort.postMessage({ message: e.message, errcode: e.errcode, ms: Date.now() - started, after })
    }
  `
  const pkg = require.resolve(process.env.DOLTLITE_TEST_PACKAGE || "../index")
  const worker = new Worker(source, { eval: true, workerData: { flag, pkg } })
  const result = await new Promise((resolve, reject) => {
    worker.on("message", m => {
      if (m === "start") setTimeout(() => Atomics.store(flag, 0, 1), 100)
      else resolve(m)
    })
    worker.on("error", reject)
  })
  await worker.terminate()
  assert.equal(result.finished, undefined)
  assert.match(result.message, /interrupt/)
  assert.equal(result.errcode, 9)
  assert.ok(result.ms < 5000, `stopped after ${result.ms} ms`)
  assert.equal(result.after, 42)
})

test("setInterruptFlag(null) removes the flag", () => {
  const db = new DatabaseSync(":memory:")
  try {
    const flag = new Int32Array(1)
    flag[0] = 1
    db.setInterruptFlag(flag)
    assert.throws(() => db.prepare("WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i < 100000) SELECT count(*) AS n FROM c").get(), /interrupt/)
    db.setInterruptFlag(null)
    assert.equal(db.prepare("WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i < 100000) SELECT count(*) AS n FROM c").get().n, 100000)
    assert.throws(() => db.setInterruptFlag(new Uint8Array(4)), /Int32Array/)
  } finally {
    db.close()
  }
})
