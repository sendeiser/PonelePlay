package app.poneleplay.local

import app.poneleplay.local.db.LocalSchema
import app.poneleplay.local.db.SqlDriver
import java.sql.Connection
import java.sql.DriverManager
import java.sql.Types

class JdbcSqliteDriver(jdbcUrl: String = "jdbc:sqlite::memory:") : SqlDriver, AutoCloseable {
    private val conn: Connection = DriverManager.getConnection(jdbcUrl)
    private val lock = Any()

    init {
        LocalSchema.ensureSchema(this)
    }

    override fun exec(sql: String, args: List<Any?>) {
        synchronized(lock) {
            conn.prepareStatement(sql).use { stmt ->
                bind(stmt, args)
                stmt.execute()
            }
        }
    }

    override fun query(sql: String, args: List<Any?>): List<Map<String, Any?>> {
        synchronized(lock) {
            conn.prepareStatement(sql).use { stmt ->
                bind(stmt, args)
                stmt.executeQuery().use { rs ->
                    val md = rs.metaData
                    val count = md.columnCount
                    val rows = mutableListOf<Map<String, Any?>>()
                    while (rs.next()) {
                        val row = LinkedHashMap<String, Any?>(count)
                        for (i in 1..count) {
                            row[md.getColumnLabel(i)] = rs.getObject(i)
                        }
                        rows.add(row)
                    }
                    return rows
                }
            }
        }
    }

    override fun <T> withTransaction(block: () -> T): T {
        synchronized(lock) {
            val prev = conn.autoCommit
            if (prev) conn.autoCommit = false
            return try {
                val res = block()
                if (prev) conn.commit()
                res
            } catch (t: Throwable) {
                if (prev) try { conn.rollback() } catch (_: Exception) {}
                throw t
            } finally {
                if (prev) conn.autoCommit = true
            }
        }
    }

    private fun bind(stmt: java.sql.PreparedStatement, args: List<Any?>) {
        args.forEachIndexed { idx, v ->
            val p = idx + 1
            when (v) {
                null -> stmt.setNull(p, Types.NULL)
                is Int -> stmt.setInt(p, v)
                is Long -> stmt.setLong(p, v)
                is Double -> stmt.setDouble(p, v)
                is Float -> stmt.setFloat(p, v)
                is Boolean -> stmt.setInt(p, if (v) 1 else 0)
                is ByteArray -> stmt.setBytes(p, v)
                else -> stmt.setString(p, v.toString())
            }
        }
    }

    override fun close() {
        conn.close()
    }
}
