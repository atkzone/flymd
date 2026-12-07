package com.flymd.saf

/*
 * Android SAF（Storage Access Framework）桥：
 *  - 目录/文件选择走 ACTION_OPEN_DOCUMENT_TREE / ACTION_OPEN_DOCUMENT / ACTION_CREATE_DOCUMENT
 *  - 目录读写走 DocumentsContract（不引 androidx.documentfile，避免多加一个构建依赖）
 *
 * 注意：这个文件是「真源码」，仓库里放在 src-tauri/mobile/android/ 下；
 * scripts/android/install-saf-plugin.sh 会在构建前把它复制进 gen/android（gen 被 gitignore）。
 */

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.util.Base64
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@TauriPlugin
class SafPlugin(private val activity: Activity) : Plugin(activity) {

  private val resolver get() = activity.contentResolver

  // ==================== 选择器 ====================

  @Command
  fun pickDirectory(invoke: Invoke) {
    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
      addFlags(
        Intent.FLAG_GRANT_READ_URI_PERMISSION or
          Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
          Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or
          Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
      )
    }
    startActivityForResult(invoke, intent, "pickDirectoryResult")
  }

  @ActivityCallback
  fun pickDirectoryResult(invoke: Invoke, result: ActivityResult) {
    resolvePicked(invoke, result)
  }

  @Command
  fun pickDocument(invoke: Invoke) {
    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
      addCategory(Intent.CATEGORY_OPENABLE)
      type = "*/*"
      putExtra(
        Intent.EXTRA_MIME_TYPES,
        arrayOf("text/markdown", "text/x-markdown", "text/plain", "application/pdf")
      )
      addFlags(
        Intent.FLAG_GRANT_READ_URI_PERMISSION or
          Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
          Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
      )
    }
    startActivityForResult(invoke, intent, "pickDocumentResult")
  }

  @ActivityCallback
  fun pickDocumentResult(invoke: Invoke, result: ActivityResult) {
    resolvePicked(invoke, result)
  }

  @Command
  fun createDocument(invoke: Invoke) {
    val args = invoke.getArgs()
    val name = safeString(args, "filename") ?: "untitled.md"
    val mime = safeString(args, "mimeType") ?: "text/markdown"
    val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
      addCategory(Intent.CATEGORY_OPENABLE)
      type = mime
      putExtra(Intent.EXTRA_TITLE, name)
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
    }
    startActivityForResult(invoke, intent, "createDocumentResult")
  }

  @ActivityCallback
  fun createDocumentResult(invoke: Invoke, result: ActivityResult) {
    resolvePicked(invoke, result)
  }

  private fun resolvePicked(invoke: Invoke, result: ActivityResult) {
    val uri = result.data?.data
    if (result.resultCode != Activity.RESULT_OK || uri == null) {
      // 取消不是错误：返回 uri=null，前端据此静默退出
      invoke.resolve(JSObject().put("uri", null as Any?))
      return
    }
    persistPermission(uri)
    invoke.resolve(uriInfo(uri))
  }

  private fun persistPermission(uri: Uri) {
    try {
      resolver.takePersistableUriPermission(
        uri,
        Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
      )
    } catch (_: Exception) {
      // 某些 provider 不提供可持久化授权，忽略即可（当次会话仍可用）
    }
  }

  // ==================== 目录 / 文件操作 ====================

  @Command
  fun listDir(invoke: Invoke) {
    val uri = requireUri(invoke)
    try {
      val childrenUri = childrenUriOf(uri)
      val out = JSArray()
      val cursor = resolver.query(
        childrenUri,
        arrayOf(
          Document.COLUMN_DOCUMENT_ID,
          Document.COLUMN_DISPLAY_NAME,
          Document.COLUMN_MIME_TYPE,
          Document.COLUMN_SIZE,
          Document.COLUMN_LAST_MODIFIED
        ),
        null, null, null
      ) ?: throw IllegalStateException("无法读取目录：$uri")

      cursor.use { c ->
        val idIdx = c.getColumnIndex(Document.COLUMN_DOCUMENT_ID)
        val nameIdx = c.getColumnIndex(Document.COLUMN_DISPLAY_NAME)
        val mimeIdx = c.getColumnIndex(Document.COLUMN_MIME_TYPE)
        val sizeIdx = c.getColumnIndex(Document.COLUMN_SIZE)
        val timeIdx = c.getColumnIndex(Document.COLUMN_LAST_MODIFIED)
        while (c.moveToNext()) {
          val docId = if (idIdx >= 0) c.getString(idIdx) else null ?: continue
          val childUri = DocumentsContract.buildDocumentUriUsingTree(uri, docId)
          val isDir = mimeIdx >= 0 && Document.MIME_TYPE_DIR == c.getString(mimeIdx)
          out.put(
            JSObject()
              .put("name", if (nameIdx >= 0) c.getString(nameIdx) else docId)
              .put("uri", childUri.toString())
              .put("isDir", isDir)
              .put("size", if (sizeIdx >= 0 && !c.isNull(sizeIdx)) c.getLong(sizeIdx) else 0L)
              .put("mtimeMs", if (timeIdx >= 0 && !c.isNull(timeIdx)) c.getLong(timeIdx) else 0L)
          )
        }
      }
      invoke.resolve(JSObject().put("entries", out))
    } catch (e: Exception) {
      invoke.reject(e.message ?: "listDir 失败", e)
    }
  }

  @Command
  fun stat(invoke: Invoke) {
    val uri = requireUri(invoke)
    try {
      val info = queryDocument(uri)
        ?: run {
          invoke.resolve(JSObject().put("exists", false))
          return
        }
      invoke.resolve(
        JSObject()
          .put("exists", true)
          .put("isDir", info.isDir)
          .put("name", info.name)
          .put("size", info.size)
          .put("mtimeMs", info.mtimeMs)
      )
    } catch (e: Exception) {
      invoke.reject(e.message ?: "stat 失败", e)
    }
  }

  @Command
  fun exists(invoke: Invoke) {
    val uri = requireUri(invoke)
    val found = try {
      queryDocument(parentDocUri(uri)) != null
    } catch (_: Exception) {
      false
    }
    invoke.resolve(JSObject().put("exists", found))
  }

  @Command
  fun readText(invoke: Invoke) {
    val uri = requireUri(invoke)
    try {
      val text = resolver.openInputStream(uri)
        ?: throw IllegalStateException("无法打开输入流：$uri")
      val content = text.use { it.bufferedReader(Charsets.UTF_8).readText() }
      invoke.resolve(JSObject().put("content", content))
    } catch (e: Exception) {
      invoke.reject(e.message ?: "readText 失败", e)
    }
  }

  @Command
  fun writeText(invoke: Invoke) {
    val args = invoke.getArgs()
    val uri = requireUri(invoke)
    val content = safeString(args, "content") ?: ""
    try {
      // "wt" = 截断重写，避免旧内容残留
      val stream = resolver.openOutputStream(uri, "wt")
        ?: throw IllegalStateException("无法打开输出流：$uri")
      stream.use { it.bufferedWriter(Charsets.UTF_8).use { w -> w.write(content) } }
      invoke.resolve(JSObject())
    } catch (e: Exception) {
      invoke.reject(e.message ?: "writeText 失败", e)
    }
  }

  /**
   * 二进制读：图片/PDF/附件不能走 readText —— UTF-8 解码会把非法字节烧成 U+FFFD，
   * 再写回去文件就废了。Tauri 的 JSON 通道又传不了 ByteArray，所以用 base64 单串。
   */
  @Command
  fun readBytes(invoke: Invoke) {
    val uri = requireUri(invoke)
    try {
      val stream = resolver.openInputStream(uri)
        ?: throw IllegalStateException("无法打开输入流：$uri")
      val bytes = stream.use { it.readBytes() }
      invoke.resolve(
        JSObject()
          .put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP))
          .put("size", bytes.size)
      )
    } catch (e: Exception) {
      invoke.reject(e.message ?: "readBytes 失败", e)
    }
  }

  @Command
  fun writeBytes(invoke: Invoke) {
    val args = invoke.getArgs()
    val uri = requireUri(invoke)
    val b64 = safeString(args, "base64") ?: ""
    try {
      val bytes = Base64.decode(b64, Base64.DEFAULT)
      val stream = resolver.openOutputStream(uri, "wt")
        ?: throw IllegalStateException("无法打开输出流：$uri")
      stream.use {
        it.write(bytes)
        it.flush()
      }
      invoke.resolve(JSObject().put("size", bytes.size))
    } catch (e: Exception) {
      invoke.reject(e.message ?: "writeBytes 失败", e)
    }
  }

  @Command
  fun createFile(invoke: Invoke) {
    createChild(invoke, isDir = false)
  }

  @Command
  fun mkdir(invoke: Invoke) {
    createChild(invoke, isDir = true)
  }

  private fun createChild(invoke: Invoke, isDir: Boolean) {
    val args = invoke.getArgs()
    val parent = parentDocUri(parseUri(safeString(args, "parentUri")))
    val name = safeString(args, "name") ?: throw IllegalArgumentException("name 不能为空")
    val mime = if (isDir) Document.MIME_TYPE_DIR
    else (safeString(args, "mime") ?: guessMime(name))
    try {
      val created = DocumentsContract.createDocument(resolver, parent, mime, name)
        ?: throw IllegalStateException("创建失败：$name（目录不允许写入？）")
      invoke.resolve(JSObject().put("uri", created.toString()).put("name", name))
    } catch (e: Exception) {
      invoke.reject(e.message ?: "create 失败", e)
    }
  }

  @Command
  fun remove(invoke: Invoke) {
    val uri = requireUri(invoke)
    try {
      val ok = DocumentsContract.deleteDocument(resolver, uri)
      if (!ok) throw IllegalStateException("删除失败：$uri")
      invoke.resolve(JSObject())
    } catch (e: Exception) {
      invoke.reject(e.message ?: "remove 失败", e)
    }
  }

  @Command
  fun rename(invoke: Invoke) {
    val args = invoke.getArgs()
    val uri = requireUri(invoke)
    val newName = safeString(args, "newName") ?: throw IllegalArgumentException("newName 不能为空")
    try {
      val renamed = DocumentsContract.renameDocument(resolver, uri, newName)
        ?: throw IllegalStateException("重命名失败：$newName")
      invoke.resolve(JSObject().put("uri", renamed.toString()).put("name", newName))
    } catch (e: Exception) {
      invoke.reject(e.message ?: "rename 失败", e)
    }
  }

  @Command
  fun persistPermission(invoke: Invoke) {
    val uri = requireUri(invoke)
    persistPermission(uri)
    invoke.resolve(JSObject())
  }

  // ==================== 内部工具 ====================

  private data class DocInfo(val name: String, val isDir: Boolean, val size: Long, val mtimeMs: Long)

  private fun queryDocument(uri: Uri): DocInfo? {
    val cursor = try {
      resolver.query(
        uri,
        arrayOf(
          Document.COLUMN_DISPLAY_NAME,
          Document.COLUMN_MIME_TYPE,
          Document.COLUMN_SIZE,
          Document.COLUMN_LAST_MODIFIED
        ),
        null, null, null
      )
    } catch (_: Exception) {
      null
    } ?: return null
    cursor.use { c ->
      if (!c.moveToFirst()) return null
      val nameIdx = c.getColumnIndex(Document.COLUMN_DISPLAY_NAME)
      val mimeIdx = c.getColumnIndex(Document.COLUMN_MIME_TYPE)
      val sizeIdx = c.getColumnIndex(Document.COLUMN_SIZE)
      val timeIdx = c.getColumnIndex(Document.COLUMN_LAST_MODIFIED)
      return DocInfo(
        name = if (nameIdx >= 0) (c.getString(nameIdx) ?: "") else "",
        isDir = mimeIdx >= 0 && Document.MIME_TYPE_DIR == c.getString(mimeIdx),
        size = if (sizeIdx >= 0 && !c.isNull(sizeIdx)) c.getLong(sizeIdx) else 0L,
        mtimeMs = if (timeIdx >= 0 && !c.isNull(timeIdx)) c.getLong(timeIdx) else 0L
      )
    }
  }

  private fun childrenUriOf(uri: Uri): Uri {
    val docId = DocumentsContract.getDocumentId(uri)
    return DocumentsContract.buildChildDocumentsUriUsingTree(uri, docId)
  }

  /** 建子项时必须是「文档 URI」：tree 根本身要先转成对应 document URI */
  private fun parentDocUri(uri: Uri): Uri {
    return if (DocumentsContract.isTreeUri(uri)) {
      DocumentsContract.buildDocumentUriUsingTree(uri, DocumentsContract.getTreeDocumentId(uri))
    } else {
      uri
    }
  }

  private fun uriInfo(uri: Uri): JSObject {
    val info = try {
      queryDocument(uri)
    } catch (_: Exception) {
      null
    }
    val name = info?.name?.takeIf { it.isNotEmpty() }
      ?: uri.lastPathSegment?.substringAfterLast('/')?.substringAfterLast(':')
      ?: ""
    return JSObject().put("uri", uri.toString()).put("name", name)
  }

  private fun parseUri(raw: String?): Uri =
    Uri.parse(raw?.takeIf { it.isNotBlank() } ?: throw IllegalArgumentException("uri 不能为空"))

  private fun requireUri(invoke: Invoke): Uri = parseUri(safeString(invoke.getArgs(), "uri"))

  private fun safeString(args: JSObject, key: String): String? =
    try {
      args.getString(key)
    } catch (_: Exception) {
      null
    }

  private fun guessMime(name: String): String = when {
    name.endsWith(".md", true) || name.endsWith(".markdown", true) -> "text/markdown"
    name.endsWith(".txt", true) -> "text/plain"
    name.endsWith(".pdf", true) -> "application/pdf"
    else -> "application/octet-stream"
  }
}
