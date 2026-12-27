package com.golammowla.zrdownloader.data.network

import com.golammowla.zrdownloader.domain.model.DownloadCategory
import com.golammowla.zrdownloader.domain.model.SegmentInfo
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import timber.log.Timber
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.RandomAccessFile
import java.net.URLDecoder
import java.security.cert.CertificateException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import javax.inject.Inject
import javax.inject.Singleton
import javax.net.ssl.SSLHandshakeException

data class ProbeResult(
    val totalBytes: Long,
    val isResumable: Boolean,
    val suggestedFilename: String,
    val category: DownloadCategory,
    val eTag: String? = null,
    val lastModified: String? = null
)

data class DownloadProgressUpdate(
    val downloadedBytes: Long,
    val totalBytes: Long,
    val percent: Float,
    val speedBps: Long,
    val speedFormatted: String,
    val etaFormatted: String,
    val segments: List<SegmentInfo>,
    val eTag: String? = null,
    val lastModified: String? = null
)

data class ContentRangeInfo(
    val start: Long,
    val end: Long,
    val total: Long?
)

open class PermanentDownloadException(message: String, cause: Throwable? = null) : IOException(message, cause)
class RangeIgnoredException(message: String) : IOException(message)
class InvalidContentRangeException(message: String) : PermanentDownloadException(message)
class ResourceChangedException(message: String) : IOException(message)

@Singleton
class DownloadEngine internal constructor(
    private val okHttpClient: OkHttpClient,
    private val multiSegmentThresholdBytes: Long,
    private val retryBaseDelayMs: Long
) {
    @Inject
    constructor(okHttpClient: OkHttpClient) : this(
        okHttpClient = okHttpClient,
        multiSegmentThresholdBytes = DEFAULT_MULTI_SEGMENT_THRESHOLD_BYTES,
        retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS
    )

    private val activeJobs = ConcurrentHashMap<String, AtomicBoolean>()
    private val taskMutexes = ConcurrentHashMap<String, Mutex>()

    suspend fun probeUrl(url: String): ProbeResult = withContext(Dispatchers.IO) {
        var totalBytes = -1L
        var isResumable = false
        var filename = sanitizeFilename(extractFilenameFromUrl(url))
        var detectedMime: String? = null
        var eTag: String? = null
        var lastModified: String? = null

        try {
            val headRequest = Request.Builder()
                .url(url)
                .header("User-Agent", USER_AGENT)
                .head()
                .build()

            okHttpClient.newCall(headRequest).execute().use { response ->
                if (response.isSuccessful) {
                    val lenHeader = response.header("Content-Length")
                    if (!lenHeader.isNullOrBlank()) {
                        totalBytes = lenHeader.toLongOrNull() ?: -1L
                    }

                    val acceptRanges = response.header("Accept-Ranges")
                    if (acceptRanges != null && acceptRanges.contains("bytes", ignoreCase = true)) {
                        isResumable = true
                    }

                    val ct = response.header("Content-Type")
                    if (!ct.isNullOrBlank()) {
                        detectedMime = ct
                    }

                    val disposition = response.header("Content-Disposition")
                    val parsedName = parseContentDispositionFilename(disposition)
                    if (!parsedName.isNullOrBlank()) {
                        filename = parsedName
                    }

                    eTag = normalizeValidator(response.header("ETag")) ?: eTag
                    lastModified = normalizeValidator(response.header("Last-Modified")) ?: lastModified
                }
            }
        } catch (e: Exception) {
            Timber.w(e, "HEAD request probe failed, attempting Range probe")
        }

        // If HEAD failed or gave no length, try GET with Range 0-0
        if (totalBytes <= 0) {
            try {
                val rangeRequest = Request.Builder()
                    .url(url)
                    .header("User-Agent", USER_AGENT)
                    .header("Range", "bytes=0-0")
                    .get()
                    .build()

                okHttpClient.newCall(rangeRequest).execute().use { response ->
                    val contentRange = parseContentRange(response.header("Content-Range"))
                    if (response.code == 206 && contentRange != null) {
                        isResumable = true
                        totalBytes = contentRange.total ?: -1L
                    } else if (response.isSuccessful) {
                        val lenHeader = response.header("Content-Length")
                        if (!lenHeader.isNullOrBlank()) {
                            totalBytes = lenHeader.toLongOrNull() ?: -1L
                        }
                    }

                    val ct = response.header("Content-Type")
                    if (!ct.isNullOrBlank()) {
                        detectedMime = ct
                    }

                    val disposition = response.header("Content-Disposition")
                    val parsedName = parseContentDispositionFilename(disposition)
                    if (!parsedName.isNullOrBlank()) {
                        filename = parsedName
                    }

                    eTag = normalizeValidator(response.header("ETag")) ?: eTag
                    lastModified = normalizeValidator(response.header("Last-Modified")) ?: lastModified
                }
            } catch (e: Exception) {
                Timber.w(e, "Range probe failed")
            }
        }

        if (!filename.contains('.')) {
            val inferredExt = extensionFromMime(detectedMime)
            if (inferredExt != null) {
                filename = sanitizeFilename("$filename.$inferredExt")
            }
        } else {
            filename = sanitizeFilename(filename)
        }

        val ext = filename.substringAfterLast('.', "")
        val category = DownloadCategory.fromExtension(ext)

        ProbeResult(
            totalBytes = totalBytes.coerceAtLeast(0L),
            isResumable = isResumable,
            suggestedFilename = filename,
            category = category,
            eTag = eTag,
            lastModified = lastModified
        )
    }

    suspend fun download(
        taskId: String,
        url: String,
        targetFile: File,
        totalBytes: Long,
        isResumable: Boolean,
        chunkCount: Int,
        existingSegments: List<SegmentInfo>,
        expectedETag: String? = null,
        expectedLastModified: String? = null,
        restartOnResourceChange: Boolean = true,
        onProgress: suspend (DownloadProgressUpdate) -> Unit
    ) = withContext(Dispatchers.IO) {
        val mutex = taskMutexes.computeIfAbsent(taskId) { Mutex() }
        mutex.withLock {
            val isCancelled = AtomicBoolean(false)
            activeJobs[taskId] = isCancelled

            val parentDir = targetFile.parentFile
            if (parentDir != null) {
                parentDir.mkdirs()
                verifyInsideDirectory(parentDir, targetFile)
            }

            val actualChunks = if (isResumable && totalBytes > multiSegmentThresholdBytes) {
                chunkCount.coerceIn(1, 32)
            } else {
                1
            }

            val canReuseExisting = targetFile.exists() &&
                targetFile.length() > 0L &&
                existingSegments.isNotEmpty() &&
                existingSegments.size == actualChunks &&
                existingSegments.all { seg ->
                    val segTotal = seg.endByte - seg.startByte + 1
                    seg.endByte >= seg.startByte && seg.downloadedBytes in 0L..segTotal
                }

            val initialSegments = if (canReuseExisting) {
                existingSegments.toMutableList()
            } else {
                if (targetFile.exists() && !canReuseExisting) {
                    RandomAccessFile(targetFile, "rw").use { it.setLength(0L) }
                }
                calculateSegments(totalBytes, actualChunks)
            }

            // Pre-allocate target file if total size is known
            if (totalBytes > 0 && (!targetFile.exists() || targetFile.length() < totalBytes)) {
                RandomAccessFile(targetFile, "rw").use { raf ->
                    raf.setLength(totalBytes)
                }
            }

            val effectiveTotalRef = AtomicLong(totalBytes)
            val downloadedBytesCounter = AtomicLong(initialSegments.sumOf { it.downloadedBytes })
            val segmentProgressMap = ConcurrentHashMap<Int, AtomicLong>()
            initialSegments.forEach { seg ->
                segmentProgressMap[seg.index] = AtomicLong(seg.downloadedBytes)
            }
            val observedETag = AtomicReference(normalizeValidator(expectedETag))
            val observedLastMod = AtomicReference(normalizeValidator(expectedLastModified))

            var lastRecordedBytes = downloadedBytesCounter.get()
            var lastTime = System.currentTimeMillis()

            // Ticker job for real-time speed & ETA calculation
            val tickerJob = launch {
                while (isActive && !isCancelled.get()) {
                    delay(800)
                    val now = System.currentTimeMillis()
                    val currentBytes = downloadedBytesCounter.get()
                    val effectiveTotal = effectiveTotalRef.get()
                    val timeDiffSec = (now - lastTime) / 1000.0

                    if (timeDiffSec > 0.4) {
                        val bytesDiff = (currentBytes - lastRecordedBytes).coerceAtLeast(0)
                        val speedBps = (bytesDiff / timeDiffSec).toLong()
                        lastRecordedBytes = currentBytes
                        lastTime = now

                        val pct = if (effectiveTotal > 0) {
                            ((currentBytes.toFloat() / effectiveTotal.toFloat()) * 100f).coerceIn(0f, 99.9f)
                        } else {
                            0f
                        }

                        val etaSec = if (speedBps > 0 && effectiveTotal > currentBytes) {
                            (effectiveTotal - currentBytes) / speedBps
                        } else {
                            -1L
                        }

                        val currentSegmentList = initialSegments.map { seg ->
                            val down = segmentProgressMap[seg.index]?.get() ?: seg.downloadedBytes
                            val segTotal = (seg.endByte - seg.startByte + 1).coerceAtLeast(1)
                            seg.copy(
                                downloadedBytes = down,
                                isComplete = down >= segTotal
                            )
                        }

                        onProgress(
                            DownloadProgressUpdate(
                                downloadedBytes = currentBytes,
                                totalBytes = effectiveTotal,
                                percent = pct,
                                speedBps = speedBps,
                                speedFormatted = formatSpeed(speedBps),
                                etaFormatted = formatEta(etaSec),
                                segments = currentSegmentList,
                                eTag = observedETag.get(),
                                lastModified = observedLastMod.get()
                            )
                        )
                    }
                }
            }

            try {
                if (actualChunks > 1) {
                    try {
                        coroutineScope {
                            val deferredList = initialSegments.map { segment ->
                                async(Dispatchers.IO) {
                                    downloadSegment(
                                        url = url,
                                        targetFile = targetFile,
                                        segment = segment,
                                        expectedTotalBytes = totalBytes,
                                        expectedETag = observedETag.get(),
                                        expectedLastModified = observedLastMod.get(),
                                        isCancelled = isCancelled,
                                        onValidators = { et, lm ->
                                            if (et != null) observedETag.compareAndSet(null, et)
                                            if (lm != null) observedLastMod.compareAndSet(null, lm)
                                        },
                                        onByteChunk = { addedBytes ->
                                            downloadedBytesCounter.addAndGet(addedBytes)
                                            segmentProgressMap[segment.index]?.addAndGet(addedBytes)
                                        }
                                    )
                                }
                            }
                            deferredList.awaitAll()
                        }
                    } catch (e: RangeIgnoredException) {
                        Timber.w(e, "Server ignored Range for segmented download; restarting safely from byte 0 in single stream")
                        resetTargetForFreshSingleStream(targetFile, downloadedBytesCounter, segmentProgressMap, initialSegments)
                        downloadSingleStream(
                            url = url,
                            targetFile = targetFile,
                            startOffset = 0L,
                            expectedTotalBytes = totalBytes,
                            expectedETag = null,
                            expectedLastModified = null,
                            restartOnResourceChange = restartOnResourceChange,
                            isCancelled = isCancelled,
                            onValidators = { et, lm ->
                                observedETag.set(et)
                                observedLastMod.set(lm)
                            },
                            onTotalDiscovered = { newTotal ->
                                if (newTotal > 0L) effectiveTotalRef.set(newTotal)
                            },
                            onResetToZero = {
                                resetTargetForFreshSingleStream(targetFile, downloadedBytesCounter, segmentProgressMap, initialSegments)
                            },
                            onByteChunk = { addedBytes ->
                                downloadedBytesCounter.addAndGet(addedBytes)
                                segmentProgressMap[0]?.addAndGet(addedBytes)
                            }
                        )
                    } catch (e: ResourceChangedException) {
                        if (!restartOnResourceChange) {
                            throw e
                        }
                        Timber.w(e, "Remote resource changed during segmented resume; restarting cleanly from byte 0")
                        resetTargetForFreshSingleStream(targetFile, downloadedBytesCounter, segmentProgressMap, initialSegments)
                        observedETag.set(null)
                        observedLastMod.set(null)
                        downloadSingleStream(
                            url = url,
                            targetFile = targetFile,
                            startOffset = 0L,
                            expectedTotalBytes = -1L,
                            expectedETag = null,
                            expectedLastModified = null,
                            restartOnResourceChange = true,
                            isCancelled = isCancelled,
                            onValidators = { et, lm ->
                                observedETag.set(et)
                                observedLastMod.set(lm)
                            },
                            onTotalDiscovered = { newTotal ->
                                if (newTotal > 0L) effectiveTotalRef.set(newTotal)
                            },
                            onResetToZero = {
                                resetTargetForFreshSingleStream(targetFile, downloadedBytesCounter, segmentProgressMap, initialSegments)
                            },
                            onByteChunk = { addedBytes ->
                                downloadedBytesCounter.addAndGet(addedBytes)
                                segmentProgressMap[0]?.addAndGet(addedBytes)
                            }
                        )
                    }
                } else {
                    // Single-stream download
                    downloadSingleStream(
                        url = url,
                        targetFile = targetFile,
                        startOffset = downloadedBytesCounter.get(),
                        expectedTotalBytes = effectiveTotalRef.get(),
                        expectedETag = observedETag.get(),
                        expectedLastModified = observedLastMod.get(),
                        restartOnResourceChange = restartOnResourceChange,
                        isCancelled = isCancelled,
                        onValidators = { et, lm ->
                            observedETag.set(et)
                            observedLastMod.set(lm)
                        },
                        onTotalDiscovered = { newTotal ->
                            if (newTotal > 0L) effectiveTotalRef.set(newTotal)
                        },
                        onResetToZero = {
                            resetTargetForFreshSingleStream(targetFile, downloadedBytesCounter, segmentProgressMap, initialSegments)
                        },
                        onByteChunk = { addedBytes ->
                            downloadedBytesCounter.addAndGet(addedBytes)
                            segmentProgressMap[0]?.addAndGet(addedBytes)
                        }
                    )
                }

                tickerJob.cancel()

                if (isCancelled.get()) {
                    throw CancellationException("Download cancelled or paused by user")
                }

                val expectedFinalTotal = effectiveTotalRef.get()
                val actualDownloaded = downloadedBytesCounter.get()
                if (expectedFinalTotal > 0L) {
                    if (actualDownloaded != expectedFinalTotal) {
                        throw IOException("Incomplete or mismatched transfer size: received $actualDownloaded bytes of expected $expectedFinalTotal")
                    }
                    val actualFileLen = targetFile.length()
                    if (actualFileLen != expectedFinalTotal) {
                        throw IOException("File size mismatch on disk: ${actualFileLen} vs expected $expectedFinalTotal")
                    }
                }

                val finalBytes = if (expectedFinalTotal > 0L) expectedFinalTotal else actualDownloaded
                val completedSegments = initialSegments.map { seg ->
                    val segTotal = (seg.endByte - seg.startByte + 1).coerceAtLeast(1)
                    seg.copy(downloadedBytes = segTotal, isComplete = true)
                }
                onProgress(
                    DownloadProgressUpdate(
                        downloadedBytes = finalBytes,
                        totalBytes = finalBytes,
                        percent = 100f,
                        speedBps = 0L,
                        speedFormatted = "Done",
                        etaFormatted = "0s",
                        segments = completedSegments,
                        eTag = observedETag.get(),
                        lastModified = observedLastMod.get()
                    )
                )
            } finally {
                tickerJob.cancel()
                activeJobs.remove(taskId)
            }
        }
    }

    private fun resetTargetForFreshSingleStream(
        targetFile: File,
        downloadedBytesCounter: AtomicLong,
        segmentProgressMap: ConcurrentHashMap<Int, AtomicLong>,
        segments: List<SegmentInfo>
    ) {
        if (targetFile.exists()) {
            RandomAccessFile(targetFile, "rw").use { it.setLength(0L) }
        }
        downloadedBytesCounter.set(0L)
        segments.forEach { seg ->
            segmentProgressMap[seg.index]?.set(0L)
        }
    }

    internal suspend fun downloadSegment(
        url: String,
        targetFile: File,
        segment: SegmentInfo,
        expectedTotalBytes: Long,
        expectedETag: String?,
        expectedLastModified: String?,
        isCancelled: AtomicBoolean,
        onValidators: (String?, String?) -> Unit,
        onByteChunk: (Long) -> Unit
    ) = withContext(Dispatchers.IO) {
        var currentStart = segment.startByte + segment.downloadedBytes
        if (currentStart > segment.endByte) return@withContext

        val segTotal = (segment.endByte - segment.startByte + 1).coerceAtLeast(0L)
        var segDownloaded = segment.downloadedBytes
        var attempt = 0

        while (segDownloaded < segTotal) {
            if (isCancelled.get()) {
                throw CancellationException("Download cancelled")
            }

            val remainingExpected = segTotal - segDownloaded
            val request = Request.Builder()
                .url(url)
                .header("User-Agent", USER_AGENT)
                .header("Accept", "*/*")
                .header("Accept-Encoding", "identity")
                .header("Range", "bytes=$currentStart-${segment.endByte}")
                .build()

            try {
                okHttpClient.newCall(request).execute().use { response ->
                    val code = response.code
                    if (code == 200) {
                        // Server ignored Range header; NEVER write full body into a segment
                        throw RangeIgnoredException("Server returned HTTP 200 ignoring Range for segment ${segment.index}")
                    }
                    if (code != 206) {
                        classifyHttpError(code, "Segment ${segment.index} failed with HTTP $code")
                    }

                    val contentRange = parseContentRange(response.header("Content-Range"))
                        ?: throw InvalidContentRangeException("Missing or invalid Content-Range on HTTP 206 for segment ${segment.index}")

                    if (contentRange.start != currentStart || contentRange.end != segment.endByte) {
                        throw InvalidContentRangeException(
                            "Content-Range mismatch for segment ${segment.index}: expected $currentStart-${segment.endByte}, got ${contentRange.start}-${contentRange.end}"
                        )
                    }
                    if (expectedTotalBytes > 0L && contentRange.total != null && contentRange.total != expectedTotalBytes) {
                        throw ResourceChangedException(
                            "Remote resource size changed during segment ${segment.index}: expected $expectedTotalBytes, got ${contentRange.total}"
                        )
                    }

                    val respETag = normalizeValidator(response.header("ETag"))
                    val respLastMod = normalizeValidator(response.header("Last-Modified"))
                    if (validatorsMismatch(expectedETag, respETag, expectedLastModified, respLastMod)) {
                        throw ResourceChangedException("Remote resource ETag/Last-Modified changed during resume")
                    }
                    onValidators(respETag, respLastMod)

                    val contentLength = response.header("Content-Length")?.toLongOrNull()
                    if (contentLength != null && contentLength != remainingExpected) {
                        throw IOException("Segment ${segment.index} Content-Length $contentLength does not match expected $remainingExpected")
                    }

                    val body = response.body ?: throw IOException("Empty body for segment ${segment.index}")
                    val input: InputStream = body.byteStream()
                    var bytesWrittenAttempt = 0L

                    RandomAccessFile(targetFile, "rw").use { raf ->
                        raf.seek(currentStart)
                        val buffer = ByteArray(BUFFER_SIZE)
                        while (true) {
                            if (isCancelled.get()) {
                                throw CancellationException("Download cancelled")
                            }
                            val bytesRead = input.read(buffer)
                            if (bytesRead == -1) break
                            if (bytesWrittenAttempt + bytesRead > remainingExpected) {
                                throw IOException("Segment ${segment.index} received extra bytes beyond range end ${segment.endByte}")
                            }
                            raf.write(buffer, 0, bytesRead)
                            bytesWrittenAttempt += bytesRead
                            segDownloaded += bytesRead
                            currentStart += bytesRead
                            onByteChunk(bytesRead.toLong())
                        }
                    }

                    if (segDownloaded < segTotal) {
                        throw IOException("Premature EOF in segment ${segment.index}: wrote $segDownloaded of $segTotal bytes")
                    }
                    return@withContext
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: RangeIgnoredException) {
                throw e
            } catch (e: ResourceChangedException) {
                throw e
            } catch (e: PermanentDownloadException) {
                throw e
            } catch (e: Exception) {
                if (!isTransientException(e) || isCancelled.get() || attempt >= MAX_RETRIES) {
                    throw e
                }
                attempt++
                val backoffMs = retryBaseDelayMs * (1L shl (attempt - 1))
                Timber.w(e, "Segment ${segment.index} transient error (attempt $attempt/$MAX_RETRIES), retrying in ${backoffMs}ms")
                delay(backoffMs)
            }
        }
    }

    private suspend fun downloadSingleStream(
        url: String,
        targetFile: File,
        startOffset: Long,
        expectedTotalBytes: Long,
        expectedETag: String?,
        expectedLastModified: String?,
        restartOnResourceChange: Boolean,
        isCancelled: AtomicBoolean,
        onValidators: (String?, String?) -> Unit,
        onTotalDiscovered: (Long) -> Unit,
        onResetToZero: () -> Unit,
        onByteChunk: (Long) -> Unit
    ) = withContext(Dispatchers.IO) {
        var currentOffset = startOffset
        var trackedTotal = expectedTotalBytes
        var storedETag = expectedETag
        var storedLastMod = expectedLastModified
        var attempt = 0

        while (true) {
            if (isCancelled.get()) {
                throw CancellationException("Download cancelled")
            }

            val builder = Request.Builder()
                .url(url)
                .header("User-Agent", USER_AGENT)
                .header("Accept", "*/*")
                .header("Accept-Encoding", "identity")

            if (currentOffset > 0L) {
                builder.header("Range", "bytes=$currentOffset-")
            }

            try {
                okHttpClient.newCall(builder.build()).execute().use { response ->
                    val code = response.code
                    if (!response.isSuccessful && code != 206) {
                        classifyHttpError(code, "HTTP error code $code")
                    }

                    val respETag = normalizeValidator(response.header("ETag"))
                    val respLastMod = normalizeValidator(response.header("Last-Modified"))

                    var resumeResetToZero = false
                    if (currentOffset > 0L) {
                        when {
                            code == 200 -> {
                                // Server ignored Range on resume -> safely restart from byte 0
                                Timber.w("Server returned HTTP 200 on resume; restarting safely from byte 0")
                                resumeResetToZero = true
                            }
                            code == 206 -> {
                                val contentRange = parseContentRange(response.header("Content-Range"))
                                    ?: throw InvalidContentRangeException("Missing or invalid Content-Range on HTTP 206 resume")
                                if (contentRange.start != currentOffset) {
                                    throw InvalidContentRangeException(
                                        "Content-Range start mismatch on resume: expected $currentOffset, got ${contentRange.start}"
                                    )
                                }
                                if (trackedTotal > 0L && contentRange.total != null && contentRange.total != trackedTotal) {
                                    if (!restartOnResourceChange) {
                                        throw ResourceChangedException("Remote resource size changed on resume")
                                    }
                                    resumeResetToZero = true
                                    trackedTotal = contentRange.total
                                } else if (validatorsMismatch(storedETag, respETag, storedLastMod, respLastMod)) {
                                    if (!restartOnResourceChange) {
                                        throw ResourceChangedException("Remote resource validator changed on resume")
                                    }
                                    resumeResetToZero = true
                                }
                            }
                        }
                    }

                    if (resumeResetToZero) {
                        onResetToZero()
                        currentOffset = 0L
                        trackedTotal = -1L
                        storedETag = null
                        storedLastMod = null
                        if (code == 206) {
                            // Server sent partial content starting >0 for old resource; re-request cleanly from byte 0
                            attempt = 0
                            throw RestartFromZeroSignal()
                        }
                    }

                    val headerLen = response.header("Content-Length")?.toLongOrNull() ?: -1L
                    if (currentOffset == 0L && headerLen > 0L) {
                        trackedTotal = headerLen
                        onTotalDiscovered(headerLen)
                    } else if (code == 206) {
                        val cr = parseContentRange(response.header("Content-Range"))
                        if (cr?.total != null && cr.total > 0L) {
                            trackedTotal = cr.total
                            onTotalDiscovered(cr.total)
                        }
                    }

                    storedETag = respETag ?: storedETag
                    storedLastMod = respLastMod ?: storedLastMod
                    onValidators(storedETag, storedLastMod)

                    val expectedThisResponse = when {
                        headerLen >= 0L -> headerLen
                        trackedTotal > 0L && currentOffset < trackedTotal -> trackedTotal - currentOffset
                        else -> -1L
                    }

                    val body = response.body ?: throw IOException("Empty response body")
                    val input = body.byteStream()
                    var bytesWrittenThisAttempt = 0L

                    RandomAccessFile(targetFile, "rw").use { raf ->
                        if (currentOffset == 0L && !resumeResetToZero) {
                            // Ensure file starts empty if overwriting without preallocation
                            if (trackedTotal <= 0L) {
                                raf.setLength(0L)
                            }
                        }
                        raf.seek(currentOffset)
                        val buffer = ByteArray(BUFFER_SIZE)
                        while (true) {
                            if (isCancelled.get()) {
                                throw CancellationException("Download cancelled")
                            }
                            val bytesRead = input.read(buffer)
                            if (bytesRead == -1) break
                            if (expectedThisResponse >= 0L && bytesWrittenThisAttempt + bytesRead > expectedThisResponse) {
                                throw IOException("Server returned more bytes than declared Content-Length ($expectedThisResponse)")
                            }
                            raf.write(buffer, 0, bytesRead)
                            bytesWrittenThisAttempt += bytesRead
                            currentOffset += bytesRead
                            onByteChunk(bytesRead.toLong())
                        }
                    }

                    if (expectedThisResponse >= 0L && bytesWrittenThisAttempt < expectedThisResponse) {
                        throw IOException("Premature EOF in stream: received $bytesWrittenThisAttempt of $expectedThisResponse bytes")
                    }
                    if (trackedTotal > 0L && currentOffset != trackedTotal) {
                        throw IOException("Stream ended at $currentOffset bytes, expected $trackedTotal bytes")
                    }
                    return@withContext
                }
            } catch (_: RestartFromZeroSignal) {
                continue
            } catch (e: CancellationException) {
                throw e
            } catch (e: ResourceChangedException) {
                throw e
            } catch (e: PermanentDownloadException) {
                throw e
            } catch (e: Exception) {
                if (!isTransientException(e) || isCancelled.get() || attempt >= MAX_RETRIES) {
                    throw e
                }
                attempt++
                val backoffMs = retryBaseDelayMs * (1L shl (attempt - 1))
                Timber.w(e, "Single stream transient error (attempt $attempt/$MAX_RETRIES), retrying in ${backoffMs}ms")
                delay(backoffMs)
            }
        }
    }

    private class RestartFromZeroSignal : IOException("Restarting from byte 0")

    private fun classifyHttpError(code: Int, message: String): Nothing {
        if (code == 408 || code == 429 || code in 500..599) {
            throw IOException("Transient $message")
        }
        throw PermanentDownloadException("Permanent $message")
    }

    private fun isTransientException(e: Exception): Boolean {
        if (e is PermanentDownloadException ||
            e is SecurityException ||
            e is SSLHandshakeException ||
            e is CertificateException ||
            e is CancellationException ||
            e is RangeIgnoredException ||
            e is ResourceChangedException
        ) {
            return false
        }
        val cause = e.cause
        if (cause is SSLHandshakeException || cause is CertificateException) {
            return false
        }
        return e is IOException
    }

    private fun normalizeValidator(raw: String?): String? {
        return raw?.trim()?.takeIf { it.isNotEmpty() }
    }

    private fun validatorsMismatch(
        expectedETag: String?,
        actualETag: String?,
        expectedLastModified: String?,
        actualLastModified: String?
    ): Boolean {
        if (!expectedETag.isNullOrBlank() && !actualETag.isNullOrBlank() && expectedETag != actualETag) {
            return true
        }
        if (!expectedLastModified.isNullOrBlank() && !actualLastModified.isNullOrBlank() && expectedLastModified != actualLastModified) {
            return true
        }
        return false
    }

    fun cancelTask(taskId: String) {
        activeJobs[taskId]?.set(true)
    }

    suspend fun awaitTaskStopped(taskId: String) {
        val mutex = taskMutexes[taskId] ?: return
        mutex.withLock {
            // Waits until active download() finishes its finally cleanup
        }
    }

    private fun calculateSegments(totalBytes: Long, chunkCount: Int): MutableList<SegmentInfo> {
        val list = mutableListOf<SegmentInfo>()
        if (totalBytes <= 0 || chunkCount <= 1) {
            list.add(SegmentInfo(index = 0, startByte = 0, endByte = (totalBytes - 1).coerceAtLeast(0), downloadedBytes = 0))
            return list
        }

        val chunkSize = totalBytes / chunkCount
        for (i in 0 until chunkCount) {
            val start = i * chunkSize
            val end = if (i == chunkCount - 1) totalBytes - 1 else (i + 1) * chunkSize - 1
            list.add(SegmentInfo(index = i, startByte = start, endByte = end, downloadedBytes = 0))
        }
        return list
    }

    companion object {
        const val USER_AGENT = "Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36"
        private const val BUFFER_SIZE = 64 * 1024
        internal const val MAX_RETRIES = 3
        private const val DEFAULT_MULTI_SEGMENT_THRESHOLD_BYTES = 1024L * 1024L
        private const val DEFAULT_RETRY_BASE_DELAY_MS = 500L

        private val CONTENT_RANGE_REGEX = Regex("^bytes\\s+(\\d+)-(\\d+)/(\\d+|\\*)$", RegexOption.IGNORE_CASE)
        private val FORBIDDEN_FILENAME_CHARS = Regex("[<>:\"/\\\\|?*]")

        fun parseContentRange(header: String?): ContentRangeInfo? {
            if (header.isNullOrBlank()) return null
            val match = CONTENT_RANGE_REGEX.matchEntire(header.trim()) ?: return null
            val start = match.groupValues[1].toLongOrNull() ?: return null
            val end = match.groupValues[2].toLongOrNull() ?: return null
            val totalStr = match.groupValues[3]
            val total = if (totalStr == "*") null else totalStr.toLongOrNull() ?: return null
            if (start < 0L || end < start) return null
            if (total != null && (total <= 0L || end >= total)) return null
            return ContentRangeInfo(start = start, end = end, total = total)
        }

        fun sanitizeFilename(rawName: String?): String {
            if (rawName.isNullOrBlank()) return "downloaded_file"
            // Strip ASCII control characters and null bytes
            val noControls = buildString(rawName.length) {
                for (ch in rawName) {
                    if (ch.code >= 0x20 && ch.code != 0x7F) {
                        append(ch)
                    }
                }
            }
            // Extract leaf segment across Unix/Windows separators so traversal prefixes aren't flattened into filenames
            val leaf = noControls
                .split('/', '\\')
                .map { it.trim() }
                .lastOrNull { it.isNotEmpty() && it != "." && it != ".." }
                ?: return "downloaded_file"

            var cleaned = leaf
                .replace("..", "_")
                .replace(FORBIDDEN_FILENAME_CHARS, "_")
                .trim(' ', '.')

            if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") {
                return "downloaded_file"
            }

            if (cleaned.length > 200) {
                val dot = cleaned.lastIndexOf('.')
                cleaned = if (dot in 1 until cleaned.length - 1 && cleaned.length - dot <= 16) {
                    val ext = cleaned.substring(dot)
                    cleaned.take(200 - ext.length) + ext
                } else {
                    cleaned.take(200)
                }
            }
            return cleaned
        }

        fun resolveSafeTargetFile(saveDir: File, filename: String): File {
            val safeName = sanitizeFilename(filename)
            val resolved = File(saveDir, safeName)
            verifyInsideDirectory(saveDir, resolved)
            return resolved
        }

        fun verifyInsideDirectory(saveDir: File, candidateFile: File): File {
            val dirPath = saveDir.canonicalFile.toPath().normalize()
            val filePath = candidateFile.canonicalFile.toPath().normalize()
            if (!filePath.startsWith(dirPath) || filePath == dirPath) {
                throw SecurityException("Target file escapes selected download directory: ${candidateFile.path}")
            }
            return candidateFile
        }

        fun extractFilenameFromUrl(url: String): String {
            return try {
                val clean = url.substringBefore('?').substringBefore('#')
                val path = java.net.URI(clean).path
                val name = path.substringAfterLast('/')
                if (name.isNotBlank()) sanitizeFilename(URLDecoder.decode(name, "UTF-8")) else "downloaded_file"
            } catch (_: Exception) {
                "downloaded_file"
            }
        }

        fun parseContentDispositionFilename(header: String?): String? {
            if (header.isNullOrBlank()) return null
            val pattern = "filename[*]?=([\"']?)([^\"';]+)\\1".toRegex(RegexOption.IGNORE_CASE)
            val match = pattern.find(header) ?: return null
            var name = match.groupValues[2].trim()
            if (name.startsWith("UTF-8''", ignoreCase = true)) {
                name = name.substring(7)
            }
            val decoded = try {
                URLDecoder.decode(name, "UTF-8")
            } catch (_: Exception) {
                name
            }
            return sanitizeFilename(decoded)
        }

        fun formatSpeed(speedBps: Long): String {
            if (speedBps <= 0) return "0 B/s"
            val kb = speedBps / 1024.0
            val mb = kb / 1024.0
            val gb = mb / 1024.0
            return when {
                gb >= 1.0 -> String.format("%.2f GB/s", gb)
                mb >= 1.0 -> String.format("%.2f MB/s", mb)
                kb >= 1.0 -> String.format("%.1f KB/s", kb)
                else -> "$speedBps B/s"
            }
        }

        fun formatEta(seconds: Long): String {
            val h = seconds / 3600
            val m = (seconds % 3600) / 60
            val s = seconds % 60
            return when {
                h > 0 -> String.format("%02d:%02d:%02d", h, m, s)
                m > 0 -> String.format("%02d:%02d", m, s)
                else -> "${s}s"
            }
        }

        fun extensionFromMime(mime: String?): String? {
            if (mime.isNullOrBlank()) return null
            val clean = mime.substringBefore(';').trim().lowercase()
            return when (clean) {
                "image/jpeg" -> "jpg"
                "image/png" -> "png"
                "image/webp" -> "webp"
                "image/gif" -> "gif"
                "image/svg+xml" -> "svg"
                "image/bmp", "image/x-ms-bmp" -> "bmp"
                "image/x-icon", "image/vnd.microsoft.icon" -> "ico"
                "image/tiff" -> "tiff"
                "image/avif" -> "avif"
                "image/heic" -> "heic"
                "image/heif" -> "heif"
                "video/mp4" -> "mp4"
                "video/x-matroska", "video/mkv" -> "mkv"
                "video/webm" -> "webm"
                "audio/mpeg", "audio/mp3" -> "mp3"
                "audio/mp4", "audio/m4a" -> "m4a"
                "application/zip" -> "zip"
                "application/x-rar-compressed", "application/vnd.rar" -> "rar"
                "application/x-7z-compressed" -> "7z"
                "application/pdf" -> "pdf"
                "application/vnd.android.package-archive" -> "apk"
                "text/plain" -> "txt"
                "text/csv" -> "csv"
                "application/json" -> "json"
                else -> null
            }
        }
    }
}
