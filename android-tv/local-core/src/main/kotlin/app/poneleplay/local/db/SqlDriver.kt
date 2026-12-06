package app.poneleplay.local.db

/**
 * Lightweight SQL abstraction shared across Android SQLite (production)
 * and JDBC SQLite (JVM unit/integration tests).
 */
interface SqlDriver {
    fun exec(sql: String, args: List<Any?> = emptyList())
    fun query(sql: String, args: List<Any?> = emptyList()): List<Map<String, Any?>>
    fun <T> withTransaction(block: () -> T): T
}

fun SqlDriver.queryOne(sql: String, args: List<Any?> = emptyList()): Map<String, Any?>? {
    return query(sql, args).firstOrNull()
}

fun Map<String, Any?>.str(key: String): String? {
    val v = this[key] ?: return null
    return v.toString()
}

fun Map<String, Any?>.reqStr(key: String, default: String = ""): String {
    return this[key]?.toString() ?: default
}

fun Map<String, Any?>.longVal(key: String, default: Long = 0L): Long {
    val v = this[key] ?: return default
    return when (v) {
        is Number -> v.toLong()
        is String -> v.toLongOrNull() ?: default
        else -> default
    }
}

fun Map<String, Any?>.intVal(key: String, default: Int = 0): Int {
    return longVal(key, default.toLong()).toInt()
}

fun Map<String, Any?>.doubleVal(key: String, default: Double = 0.0): Double {
    val v = this[key] ?: return default
    return when (v) {
        is Number -> v.toDouble()
        is String -> v.toDoubleOrNull() ?: default
        else -> default
    }
}

fun Map<String, Any?>.boolVal(key: String, default: Boolean = false): Boolean {
    val v = this[key] ?: return default
    return when (v) {
        is Boolean -> v
        is Number -> v.toInt() != 0
        is String -> v == "1" || v.equals("true", ignoreCase = true)
        else -> default
    }
}
