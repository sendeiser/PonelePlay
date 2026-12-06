package app.poneleplay.local.db

import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper

/**
 * Android SQLite implementation of [SqlDriver] using WAL mode and synchronized write locking.
 */
class AndroidSqliteDriver(
    context: Context,
    dbName: String = "poneleplay_local.db"
) : SQLiteOpenHelper(context.applicationContext, dbName, null, 1), SqlDriver {

    private val lock = Any()

    override fun onConfigure(db: SQLiteDatabase) {
        super.onConfigure(db)
        db.setForeignKeyConstraintsEnabled(true)
        db.enableWriteAheadLogging()
    }

    override fun onCreate(db: SQLiteDatabase) {
        // Schema is initialized idempotently via LocalSchema.ensureSchema(this)
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        // Idempotent migrations handled by LocalSchema
    }

    override fun exec(sql: String, args: List<Any?>) {
        synchronized(lock) {
            val db = writableDatabase
            if (args.isEmpty()) {
                db.execSQL(sql)
            } else {
                val stmt = db.compileStatement(sql)
                stmt.use {
                    args.forEachIndexed { idx, value ->
                        val bindIdx = idx + 1
                        when (value) {
                            null -> it.bindNull(bindIdx)
                            is Int -> it.bindLong(bindIdx, value.toLong())
                            is Long -> it.bindLong(bindIdx, value)
                            is Float -> it.bindDouble(bindIdx, value.toDouble())
                            is Double -> it.bindDouble(bindIdx, value)
                            is Boolean -> it.bindLong(bindIdx, if (value) 1L else 0L)
                            is ByteArray -> it.bindBlob(bindIdx, value)
                            else -> it.bindString(bindIdx, value.toString())
                        }
                    }
                    it.execute()
                }
            }
        }
    }

    override fun query(sql: String, args: List<Any?>): List<Map<String, Any?>> {
        synchronized(lock) {
            val db = writableDatabase
            val stringArgs = args.map {
                when (it) {
                    null -> ""
                    is Boolean -> if (it) "1" else "0"
                    else -> it.toString()
                }
            }.toTypedArray()

            val cursor = db.rawQuery(sql, stringArgs)
            cursor.use { c ->
                val result = mutableListOf<Map<String, Any?>>()
                val colCount = c.columnCount
                val colNames = Array(colCount) { i -> c.getColumnName(i) }
                while (c.moveToNext()) {
                    val row = LinkedHashMap<String, Any?>(colCount)
                    for (i in 0 until colCount) {
                        row[colNames[i]] = when (c.getType(i)) {
                            Cursor.FIELD_TYPE_NULL -> null
                            Cursor.FIELD_TYPE_INTEGER -> c.getLong(i)
                            Cursor.FIELD_TYPE_FLOAT -> c.getDouble(i)
                            Cursor.FIELD_TYPE_BLOB -> c.getBlob(i)
                            else -> c.getString(i)
                        }
                    }
                    result.add(row)
                }
                return result
            }
        }
    }

    override fun <T> withTransaction(block: () -> T): T {
        synchronized(lock) {
            val db = writableDatabase
            val alreadyInTx = db.inTransaction()
            if (!alreadyInTx) {
                db.beginTransaction()
            }
            return try {
                val value = block()
                if (!alreadyInTx) {
                    db.setTransactionSuccessful()
                }
                value
            } finally {
                if (!alreadyInTx) {
                    db.endTransaction()
                }
            }
        }
    }
}
