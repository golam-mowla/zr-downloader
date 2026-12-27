package com.golammowla.zrdownloader.data.repository

import android.content.Context
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.workDataOf
import com.golammowla.zrdownloader.data.database.dao.DownloadDao
import com.golammowla.zrdownloader.data.database.entity.DownloadEntity
import com.golammowla.zrdownloader.data.network.DownloadEngine
import com.golammowla.zrdownloader.data.preferences.UserPreferencesRepository
import com.golammowla.zrdownloader.data.worker.DownloadWorker
import com.golammowla.zrdownloader.domain.model.DownloadCategory
import com.golammowla.zrdownloader.domain.model.DownloadItem
import com.golammowla.zrdownloader.domain.model.DownloadStatus
import com.golammowla.zrdownloader.domain.repository.DownloadRepository
import com.yausername.youtubedl_android.YoutubeDL
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import java.io.File
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class DownloadRepositoryImpl @Inject constructor(
    @ApplicationContext private val context: Context,
    private val downloadDao: DownloadDao,
    private val downloadEngine: DownloadEngine,
    private val preferencesRepository: UserPreferencesRepository
) : DownloadRepository {

    private val workManager by lazy { WorkManager.getInstance(context) }
    private val taskLocks = ConcurrentHashMap<String, Mutex>()

    private fun isMediaUrl(url: String): Boolean {
        val lower = url.lowercase()
        return lower.contains("youtube.com") || lower.contains("youtu.be") ||
                lower.contains("googlevideo.com") || lower.contains("instagram.com") ||
                lower.contains("facebook.com") || lower.contains("fb.watch") ||
                lower.contains("tiktok.com") || lower.contains("kick.com") ||
                lower.contains("twitch.tv") || lower.contains("twitter.com") ||
                lower.contains("x.com") || lower.contains("vimeo.com") ||
                lower.contains("reddit.com") || lower.contains("v.redd.it") ||
                lower.contains("dailymotion.com") || lower.contains("rumble.com") ||
                lower.contains("bilibili.com") || lower.contains("soundcloud.com") ||
                lower.contains("bandcamp.com") || lower.contains("mixcloud.com") ||
                lower.contains("streamable.com")
    }

    private fun isTorrentUrl(url: String): Boolean {
        val trimmed = url.trim()
        val lowerPath = trimmed.substringBefore('?').substringBefore('#').lowercase()
        return trimmed.startsWith("magnet:", ignoreCase = true) || lowerPath.endsWith(".torrent")
    }

    override fun getAllDownloads(): Flow<List<DownloadItem>> {
        return downloadDao.getAllFlow().map { list -> list.map { it.toDomain() } }
    }

    override fun getDownloadsByCategory(category: DownloadCategory): Flow<List<DownloadItem>> {
        return if (category == DownloadCategory.ALL) {
            getAllDownloads()
        } else {
            downloadDao.getByCategoryFlow(category.name).map { list -> list.map { it.toDomain() } }
        }
    }

    override fun getDownloadById(id: String): Flow<DownloadItem?> {
        return downloadDao.getByIdFlow(id).map { it?.toDomain() }
    }

    override suspend fun getDownload(id: String): DownloadItem? {
        return downloadDao.getById(id)?.toDomain()
    }

    override suspend fun startDownload(
        url: String,
        filename: String?,
        savePath: String?,
        chunkCount: Int
    ): String {
        val cleanUrl = url.trim()
        val taskId = "zr_${System.currentTimeMillis()}_${UUID.randomUUID().toString().take(6)}"
        val prefs = preferencesRepository.preferencesFlow.first()
        val finalSavePath = savePath?.takeIf { it.isNotBlank() } ?: prefs.downloadPath

        if (isTorrentUrl(cleanUrl)) {
            val safeTorrentName = DownloadEngine.sanitizeFilename(
                filename?.takeIf { it.isNotBlank() } ?: "Torrent_Download.torrent"
            )
            val errItem = DownloadItem(
                id = taskId,
                url = cleanUrl,
                filename = safeTorrentName,
                savePath = finalSavePath,
                totalBytes = 0L,
                downloadedBytes = 0L,
                percent = 0f,
                status = DownloadStatus.ERROR,
                category = DownloadCategory.TORRENTS,
                chunkCount = 1,
                isResumable = false,
                speedFormatted = "Desktop Only",
                errorMessage = "BitTorrent / Magnet downloads are currently supported on ZR Downloader Desktop only.",
                createdAt = System.currentTimeMillis()
            )
            downloadDao.insert(DownloadEntity.fromDomain(errItem))
            return taskId
        }

        val isMedia = isMediaUrl(cleanUrl)
        val probeResult = if (isMedia) null else downloadEngine.probeUrl(cleanUrl)

        val rawFilename = filename?.takeIf { it.isNotBlank() }
            ?: probeResult?.suggestedFilename
            ?: if (isMedia) "Media_${System.currentTimeMillis()}.mp4" else "downloaded_file"
        val finalFilename = DownloadEngine.sanitizeFilename(rawFilename)

        val finalChunks = if (chunkCount in 1..32) chunkCount else prefs.defaultConnections
        val isAudio = finalFilename.endsWith(".mp3", ignoreCase = true) ||
                finalFilename.endsWith(".m4a", ignoreCase = true) ||
                finalFilename.endsWith(".opus", ignoreCase = true) ||
                finalFilename.contains("[Audio]", ignoreCase = true) ||
                finalFilename.contains("[audio_id_", ignoreCase = true)
        val category = when {
            isAudio -> DownloadCategory.AUDIO
            isMedia -> DownloadCategory.VIDEOS
            else -> probeResult?.category ?: DownloadCategory.ALL
        }

        val totalBytes = if (isMedia) -1L else (probeResult?.totalBytes ?: 0L)
        val isResumable = if (isMedia) true else (probeResult?.isResumable ?: false)

        val item = DownloadItem(
            id = taskId,
            url = cleanUrl,
            filename = finalFilename,
            savePath = finalSavePath,
            totalBytes = totalBytes,
            downloadedBytes = 0L,
            percent = 0f,
            status = DownloadStatus.DOWNLOADING,
            category = category,
            chunkCount = finalChunks,
            isResumable = isResumable,
            createdAt = System.currentTimeMillis(),
            eTag = probeResult?.eTag,
            lastModified = probeResult?.lastModified
        )

        downloadDao.insert(DownloadEntity.fromDomain(item))
        taskLocks.computeIfAbsent(taskId) { Mutex() }.withLock {
            enqueueWorkerLocked(taskId, prefs.wifiOnly)
        }

        return taskId
    }

    override suspend fun pauseDownload(id: String) {
        taskLocks.computeIfAbsent(id) { Mutex() }.withLock {
            stopActiveWorkAndAwait(id)
            val current = downloadDao.getById(id)?.toDomain()
            if (current != null && !current.isCompleted) {
                downloadDao.update(
                    DownloadEntity.fromDomain(
                        current.copy(status = DownloadStatus.PAUSED, speedFormatted = "Paused", etaFormatted = "--")
                    )
                )
            }
        }
    }

    override suspend fun resumeDownload(id: String) {
        taskLocks.computeIfAbsent(id) { Mutex() }.withLock {
            val item = downloadDao.getById(id)?.toDomain() ?: return
            if (item.isCompleted) return
            stopActiveWorkAndAwait(id)
            val prefs = preferencesRepository.preferencesFlow.first()

            val latest = downloadDao.getById(id)?.toDomain() ?: item
            downloadDao.update(
                DownloadEntity.fromDomain(
                    latest.copy(
                        status = DownloadStatus.DOWNLOADING,
                        errorMessage = null,
                        speedFormatted = "Resuming...",
                        etaFormatted = "--"
                    )
                )
            )
            enqueueWorkerLocked(id, prefs.wifiOnly)
        }
    }

    override suspend fun deleteDownload(id: String, deleteFile: Boolean) {
        taskLocks.computeIfAbsent(id) { Mutex() }.withLock {
            stopActiveWorkAndAwait(id)
            val item = downloadDao.getById(id)?.toDomain()
            downloadDao.deleteById(id)

            if (deleteFile && item != null) {
                try {
                    val file = DownloadEngine.resolveSafeTargetFile(File(item.savePath), item.filename)
                    if (file.exists()) file.delete()
                    val partDir = File(item.savePath, ".zr_tmp_$id")
                    if (partDir.exists()) partDir.deleteRecursively()
                } catch (_: Exception) {
                    // Ignore file deletion errors
                }
            }
        }
    }

    override suspend fun cancelDownload(id: String) {
        taskLocks.computeIfAbsent(id) { Mutex() }.withLock {
            stopActiveWorkAndAwait(id)
            val current = downloadDao.getById(id)?.toDomain()
            if (current != null && !current.isCompleted) {
                downloadDao.update(
                    DownloadEntity.fromDomain(
                        current.copy(status = DownloadStatus.PAUSED, speedFormatted = "Cancelled", etaFormatted = "--")
                    )
                )
            }
        }
    }

    override suspend fun retryDownload(id: String) {
        resumeDownload(id)
    }

    override suspend fun updateDownload(item: DownloadItem) {
        downloadDao.update(DownloadEntity.fromDomain(item))
    }

    private suspend fun stopActiveWorkAndAwait(id: String) {
        try {
            YoutubeDL.getInstance().destroyProcessById(id)
        } catch (_: Exception) {}
        downloadEngine.cancelTask(id)
        workManager.cancelUniqueWork(id)
        withTimeoutOrNull(4000L) {
            workManager.getWorkInfosForUniqueWorkFlow(id).first { infos ->
                infos.isEmpty() || infos.all { it.state.isFinished }
            }
        }
        downloadEngine.awaitTaskStopped(id)
    }

    private suspend fun enqueueWorkerLocked(taskId: String, wifiOnly: Boolean) {
        withTimeoutOrNull(4000L) {
            workManager.getWorkInfosForUniqueWorkFlow(taskId).first { infos ->
                infos.isEmpty() || infos.all { it.state.isFinished }
            }
        }
        downloadEngine.awaitTaskStopped(taskId)

        val constraints = Constraints.Builder()
            .setRequiredNetworkType(if (wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED)
            .build()

        val request = OneTimeWorkRequestBuilder<DownloadWorker>()
            .setConstraints(constraints)
            .setInputData(workDataOf(DownloadWorker.KEY_TASK_ID to taskId))
            .build()

        workManager.enqueueUniqueWork(taskId, ExistingWorkPolicy.KEEP, request)
    }
}
