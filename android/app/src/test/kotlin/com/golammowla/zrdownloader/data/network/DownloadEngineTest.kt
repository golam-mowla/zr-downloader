package com.golammowla.zrdownloader.data.network

import com.golammowla.zrdownloader.domain.model.SegmentInfo
import kotlinx.coroutines.runBlocking
import okhttp3.ConnectionPool
import okhttp3.OkHttpClient
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.BufferedReader
import java.io.File
import java.io.IOException
import java.io.InputStreamReader
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

class DownloadEngineTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private fun newClient(): OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(5, TimeUnit.SECONDS)
        .connectionPool(ConnectionPool(0, 1, TimeUnit.MILLISECONDS))
        .retryOnConnectionFailure(false)
        .build()

    private fun newEngine(
        thresholdBytes: Long = 1024L,
        retryDelayMs: Long = 10L
    ): DownloadEngine = DownloadEngine(
        okHttpClient = newClient(),
        multiSegmentThresholdBytes = thresholdBytes,
        retryBaseDelayMs = retryDelayMs
    )

    private fun deterministicBytes(size: Int, seedByte: Int = 31): ByteArray =
        ByteArray(size) { i -> ((i * 17 + seedByte) and 0xFF).toByte() }

    private fun serverUrl(serverSocket: ServerSocket): String =
        "http://127.0.0.1:${serverSocket.localPort}/file.bin"

    private fun withServer(
        handler: (Socket, String, Map<String, String>) -> Unit,
        block: (url: String) -> Unit
    ) {
        val server = ServerSocket(0)
        val running = AtomicBoolean(true)
        val acceptThread = thread(isDaemon = true) {
            while (running.get()) {
                val socket = try {
                    server.accept()
                } catch (_: Exception) {
                    break
                }
                thread(isDaemon = true) {
                    socket.use { sock ->
                        try {
                            val reader = BufferedReader(InputStreamReader(sock.getInputStream()))
                            val requestLine = reader.readLine() ?: return@use
                            val headers = mutableMapOf<String, String>()
                            while (true) {
                                val line = reader.readLine() ?: break
                                if (line.isEmpty()) break
                                val idx = line.indexOf(':')
                                if (idx > 0) {
                                    headers[line.substring(0, idx).trim().lowercase()] =
                                        line.substring(idx + 1).trim()
                                }
                            }
                            handler(sock, requestLine, headers)
                        } catch (_: Exception) {
                        }
                    }
                }
            }
        }
        try {
            block(serverUrl(server))
        } finally {
            running.set(false)
            try {
                server.close()
            } catch (_: Exception) {}
            acceptThread.join(1000)
        }
    }

    @Test
    fun segmented206WithValidContentRangeCompletesExactly() {
        val payload = deterministicBytes(8192)
        val engine = newEngine(thresholdBytes = 1024L)
        val target = File(tempFolder.root, "valid_206.bin")

        withServer({ sock, reqLine, headers ->
            val out = sock.getOutputStream()
            val rangeHeader = headers["range"]
            if (reqLine.startsWith("HEAD")) {
                out.write(
                    ("HTTP/1.1 200 OK\r\n" +
                        "Content-Length: ${payload.size}\r\n" +
                        "Accept-Ranges: bytes\r\n" +
                        "ETag: \"v1\"\r\n\r\n").toByteArray()
                )
            } else if (rangeHeader != null && rangeHeader.startsWith("bytes=")) {
                val spec = rangeHeader.removePrefix("bytes=").split("-")
                val start = spec[0].toInt()
                val end = if (spec.size > 1 && spec[1].isNotEmpty()) spec[1].toInt() else payload.size - 1
                val slice = payload.copyOfRange(start, end + 1)
                out.write(
                    ("HTTP/1.1 206 Partial Content\r\n" +
                        "Content-Range: bytes $start-$end/${payload.size}\r\n" +
                        "Content-Length: ${slice.size}\r\n" +
                        "ETag: \"v1\"\r\n\r\n").toByteArray()
                )
                out.write(slice)
            } else {
                out.write(
                    ("HTTP/1.1 200 OK\r\n" +
                        "Content-Length: ${payload.size}\r\n\r\n").toByteArray()
                )
                out.write(payload)
            }
            out.flush()
        }) { url ->
            var finalPercent = 0f
            runBlocking {
                engine.download(
                    taskId = "t-206",
                    url = url,
                    targetFile = target,
                    totalBytes = payload.size.toLong(),
                    isResumable = true,
                    chunkCount = 4,
                    existingSegments = emptyList(),
                    onProgress = { finalPercent = it.percent }
                )
            }
            assertEquals(100f, finalPercent)
            assertArrayEquals(payload, target.readBytes())
        }
    }

    @Test
    fun segmentedRequestRejects200IgnoredRangeAndSafeFallbackWritesExactFile() {
        val payload = deterministicBytes(4096)
        val engine = newEngine(thresholdBytes = 512L)
        val target = File(tempFolder.root, "ignored_range.bin")

        withServer({ sock, _, _ ->
            val out = sock.getOutputStream()
            // Always ignore Range and return 200 with full body
            out.write(
                ("HTTP/1.1 200 OK\r\n" +
                    "Content-Length: ${payload.size}\r\n\r\n").toByteArray()
            )
            out.write(payload)
            out.flush()
        }) { url ->
            // 1. Direct downloadSegment must reject HTTP 200 without writing any bytes
            val segTarget = File(tempFolder.root, "seg_only.bin")
            var threwRangeIgnored = false
            runBlocking {
                try {
                    engine.downloadSegment(
                        url = url,
                        targetFile = segTarget,
                        segment = SegmentInfo(0, 0, 1023, 0),
                        expectedTotalBytes = payload.size.toLong(),
                        expectedETag = null,
                        expectedLastModified = null,
                        isCancelled = AtomicBoolean(false),
                        onValidators = { _, _ -> },
                        onByteChunk = {}
                    )
                } catch (_: RangeIgnoredException) {
                    threwRangeIgnored = true
                }
            }
            assertTrue("Expected RangeIgnoredException on HTTP 200 for segment", threwRangeIgnored)
            assertFalse("Segment file must not be written when 200 is returned", segTarget.exists())

            // 2. Full download() falls back cleanly from byte 0 in single stream
            var finalPercent = 0f
            runBlocking {
                engine.download(
                    taskId = "t-200-fallback",
                    url = url,
                    targetFile = target,
                    totalBytes = payload.size.toLong(),
                    isResumable = true,
                    chunkCount = 4,
                    existingSegments = emptyList(),
                    onProgress = { finalPercent = it.percent }
                )
            }
            assertEquals(100f, finalPercent)
            assertArrayEquals(payload, target.readBytes())
        }
    }

    @Test
    fun resumeReceiving200RestartsFromByteZeroSafely() {
        val payload = deterministicBytes(4096, seedByte = 99)
        val engine = newEngine(thresholdBytes = 10_000_000L) // single stream resume
        val target = File(tempFolder.root, "resume_200.bin")
        // Simulate partial file of 1024 stale bytes on disk
        target.writeBytes(ByteArray(1024) { 0x55 })
        val partialSegments = listOf(SegmentInfo(0, 0, payload.size - 1L, 1024L))

        withServer({ sock, _, _ ->
            val out = sock.getOutputStream()
            // Ignore Range header and return full 200 response
            out.write(
                ("HTTP/1.1 200 OK\r\n" +
                    "Content-Length: ${payload.size}\r\n\r\n").toByteArray()
            )
            out.write(payload)
            out.flush()
        }) { url ->
            var finalPercent = 0f
            runBlocking {
                engine.download(
                    taskId = "t-resume-200",
                    url = url,
                    targetFile = target,
                    totalBytes = payload.size.toLong(),
                    isResumable = true,
                    chunkCount = 1,
                    existingSegments = partialSegments,
                    onProgress = { finalPercent = it.percent }
                )
            }
            assertEquals(100f, finalPercent)
            assertEquals(payload.size.toLong(), target.length())
            assertArrayEquals(payload, target.readBytes())
        }
    }

    @Test
    fun invalidContentRangeFailsInsteadOfCompleting() {
        val payload = deterministicBytes(4096)
        val engine = newEngine(thresholdBytes = 512L)
        val target = File(tempFolder.root, "bad_range.bin")

        withServer({ sock, _, _ ->
            val out = sock.getOutputStream()
            // Return 206 with mismatched Content-Range
            out.write(
                ("HTTP/1.1 206 Partial Content\r\n" +
                    "Content-Range: bytes 0-99/${payload.size}\r\n" +
                    "Content-Length: 100\r\n\r\n").toByteArray()
            )
            out.write(payload.copyOfRange(0, 100))
            out.flush()
        }) { url ->
            var threw = false
            var completed = false
            runBlocking {
                try {
                    engine.download(
                        taskId = "t-bad-cr",
                        url = url,
                        targetFile = target,
                        totalBytes = payload.size.toLong(),
                        isResumable = true,
                        chunkCount = 4,
                        existingSegments = emptyList(),
                        onProgress = { if (it.percent >= 100f) completed = true }
                    )
                } catch (_: InvalidContentRangeException) {
                    threw = true
                }
            }
            assertTrue("Invalid Content-Range should throw InvalidContentRangeException", threw)
            assertFalse("Invalid Content-Range must not mark download completed", completed)
        }
    }

    @Test
    fun prematureEofFailsAfterRetriesAndNeverMarksComplete() {
        val total = 4096
        val engine = newEngine(thresholdBytes = 10_000_000L, retryDelayMs = 5L)
        val target = File(tempFolder.root, "truncated.bin")
        val attempts = AtomicInteger(0)

        withServer({ sock, _, _ ->
            attempts.incrementAndGet()
            val out = sock.getOutputStream()
            // Claim Content-Length 4096 but close after 1000 bytes
            out.write(
                ("HTTP/1.1 200 OK\r\n" +
                    "Content-Length: $total\r\n\r\n").toByteArray()
            )
            out.write(deterministicBytes(1000))
            out.flush()
            sock.close()
        }) { url ->
            var threwIo = false
            var completed = false
            runBlocking {
                try {
                    engine.download(
                        taskId = "t-eof",
                        url = url,
                        targetFile = target,
                        totalBytes = total.toLong(),
                        isResumable = false,
                        chunkCount = 1,
                        existingSegments = emptyList(),
                        onProgress = { if (it.percent >= 100f) completed = true }
                    )
                } catch (_: IOException) {
                    threwIo = true
                }
            }
            assertTrue("Premature EOF must throw IOException", threwIo)
            assertFalse("Truncated download must never reach 100%", completed)
            assertEquals(1 + DownloadEngine.MAX_RETRIES, attempts.get())
        }
    }

    @Test
    fun resourceChangeOnResumeIsDetectedAndReplacedCleanly() {
        val oldBytes = deterministicBytes(4096, seedByte = 11)
        val newBytes = deterministicBytes(4096, seedByte = 77)
        val engine = newEngine(thresholdBytes = 10_000_000L)
        val target = File(tempFolder.root, "changed.bin")
        // Write first 1024 bytes of old resource
        target.writeBytes(oldBytes.copyOfRange(0, 1024))
        val existing = listOf(SegmentInfo(0, 0, oldBytes.size - 1L, 1024L))

        withServer({ sock, _, headers ->
            val out = sock.getOutputStream()
            val range = headers["range"]
            if (range != null && range.startsWith("bytes=1024-")) {
                val slice = newBytes.copyOfRange(1024, newBytes.size)
                out.write(
                    ("HTTP/1.1 206 Partial Content\r\n" +
                        "Content-Range: bytes 1024-${newBytes.size - 1}/${newBytes.size}\r\n" +
                        "Content-Length: ${slice.size}\r\n" +
                        "ETag: \"v2\"\r\n\r\n").toByteArray()
                )
                out.write(slice)
            } else {
                out.write(
                    ("HTTP/1.1 200 OK\r\n" +
                        "Content-Length: ${newBytes.size}\r\n" +
                        "ETag: \"v2\"\r\n\r\n").toByteArray()
                )
                out.write(newBytes)
            }
            out.flush()
        }) { url ->
            // Mode 1: strict check (restartOnResourceChange = false) must throw ResourceChangedException
            var threwChanged = false
            runBlocking {
                try {
                    engine.download(
                        taskId = "t-res-strict",
                        url = url,
                        targetFile = target,
                        totalBytes = oldBytes.size.toLong(),
                        isResumable = true,
                        chunkCount = 1,
                        existingSegments = existing,
                        expectedETag = "\"v1\"",
                        restartOnResourceChange = false,
                        onProgress = {}
                    )
                } catch (_: ResourceChangedException) {
                    threwChanged = true
                }
            }
            assertTrue("Expected ResourceChangedException when ETag differs", threwChanged)

            // Mode 2: auto-restart (default) restarts from byte 0 so file matches newBytes 100% (no old prefix)
            runBlocking {
                engine.download(
                    taskId = "t-res-restart",
                    url = url,
                    targetFile = target,
                    totalBytes = oldBytes.size.toLong(),
                    isResumable = true,
                    chunkCount = 1,
                    existingSegments = existing,
                    expectedETag = "\"v1\"",
                    restartOnResourceChange = true,
                    onProgress = {}
                )
            }
            assertArrayEquals(newBytes, target.readBytes())
        }
    }

    @Test
    fun unsafeFilenamesAreSanitizedAndEscapesRejected() {
        val dir = tempFolder.newFolder("downloads")
        assertEquals("evil.bin", DownloadEngine.sanitizeFilename("../../evil.bin"))
        assertEquals("baz.zip", DownloadEngine.sanitizeFilename("foo/bar\\baz.zip"))
        assertEquals("downloaded_file", DownloadEngine.sanitizeFilename(".."))
        assertEquals("abc_d.txt", DownloadEngine.sanitizeFilename("a\u0000b\u001Fc:d.txt"))
        assertEquals("ab_c.txt", DownloadEngine.sanitizeFilename("a\u0000b\u001F:c.txt"))

        val safeTarget = DownloadEngine.resolveSafeTargetFile(dir, "../nested/../../report?.pdf")
        assertEquals(dir.canonicalFile, safeTarget.parentFile.canonicalFile)
        assertEquals("report_.pdf", safeTarget.name)

        var escapedThrew = false
        try {
            DownloadEngine.verifyInsideDirectory(dir, File(dir, "../outside.txt"))
        } catch (_: SecurityException) {
            escapedThrew = true
        }
        assertTrue("Path escaping download directory must throw SecurityException", escapedThrew)
    }

    @Test
    fun retryLimitStopsTransientErrorsAndSkipsPermanentErrors() {
        val engine = newEngine(thresholdBytes = 10_000_000L, retryDelayMs = 5L)

        // 1. Transient 503 fails after 1 + MAX_RETRIES attempts
        val transientAttempts = AtomicInteger(0)
        withServer({ sock, _, _ ->
            transientAttempts.incrementAndGet()
            sock.getOutputStream().write(
                "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray()
            )
            sock.getOutputStream().flush()
        }) { url ->
            var threw = false
            runBlocking {
                try {
                    engine.download(
                        taskId = "t-503",
                        url = url,
                        targetFile = File(tempFolder.root, "503.bin"),
                        totalBytes = 0L,
                        isResumable = false,
                        chunkCount = 1,
                        existingSegments = emptyList(),
                        onProgress = {}
                    )
                } catch (_: IOException) {
                    threw = true
                }
            }
            assertTrue(threw)
            assertEquals(1 + DownloadEngine.MAX_RETRIES, transientAttempts.get())
        }

        // 2. Permanent 404 fails on the first attempt with 0 retries
        val permAttempts = AtomicInteger(0)
        withServer({ sock, _, _ ->
            permAttempts.incrementAndGet()
            sock.getOutputStream().write(
                "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray()
            )
            sock.getOutputStream().flush()
        }) { url ->
            var threwPerm = false
            runBlocking {
                try {
                    engine.download(
                        taskId = "t-404",
                        url = url,
                        targetFile = File(tempFolder.root, "404.bin"),
                        totalBytes = 0L,
                        isResumable = false,
                        chunkCount = 1,
                        existingSegments = emptyList(),
                        onProgress = {}
                    )
                } catch (_: PermanentDownloadException) {
                    threwPerm = true
                }
            }
            assertTrue("Expected PermanentDownloadException on HTTP 404", threwPerm)
            assertEquals("Permanent errors must not retry", 1, permAttempts.get())
        }
    }

    @Test
    fun deletedTargetFileIgnoresStaleExistingSegments() {
        val payload = deterministicBytes(4096, seedByte = 55)
        val engine = newEngine(thresholdBytes = 512L)
        val deletedTarget = File(tempFolder.root, "missing_partial.bin")
        assertFalse(deletedTarget.exists())
        val staleSegments = (0 until 4).map { idx ->
            val start = idx * 1024L
            val end = (idx + 1) * 1024L - 1
            SegmentInfo(idx, start, end, downloadedBytes = 512L)
        }

        withServer({ sock, _, headers ->
            val out = sock.getOutputStream()
            val range = headers["range"] ?: "bytes=0-${payload.size - 1}"
            val spec = range.removePrefix("bytes=").split("-")
            val start = spec[0].toInt()
            val end = if (spec.size > 1 && spec[1].isNotEmpty()) spec[1].toInt() else payload.size - 1
            val slice = payload.copyOfRange(start, end + 1)
            out.write(
                ("HTTP/1.1 206 Partial Content\r\n" +
                    "Content-Range: bytes $start-$end/${payload.size}\r\n" +
                    "Content-Length: ${slice.size}\r\n\r\n").toByteArray()
            )
            out.write(slice)
            out.flush()
        }) { url ->
            runBlocking {
                engine.download(
                    taskId = "t-missing",
                    url = url,
                    targetFile = deletedTarget,
                    totalBytes = payload.size.toLong(),
                    isResumable = true,
                    chunkCount = 4,
                    existingSegments = staleSegments,
                    onProgress = {}
                )
            }
            assertArrayEquals(payload, deletedTarget.readBytes())
        }
    }
}
