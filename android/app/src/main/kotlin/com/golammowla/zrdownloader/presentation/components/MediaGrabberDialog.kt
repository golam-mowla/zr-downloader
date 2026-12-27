package com.golammowla.zrdownloader.presentation.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AutoAwesome
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.Movie
import androidx.compose.material.icons.filled.MusicNote
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import coil.compose.AsyncImage
import com.golammowla.zrdownloader.presentation.theme.GlassAccentGradientEnd
import com.golammowla.zrdownloader.presentation.theme.GlassAccentGradientStart
import com.golammowla.zrdownloader.presentation.theme.PrimaryBlue
import com.yausername.youtubedl_android.YoutubeDL
import com.yausername.youtubedl_android.YoutubeDLRequest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import timber.log.Timber

data class GrabberFormat(
    val id: String,
    val label: String,
    val ext: String,
    val isAudio: Boolean,
    val height: Int = 0,
    val streamUrl: String? = null,
    val sizeText: String? = null,
    val codecTag: String? = null
)

private fun shortCodecName(vcodec: String?, acodec: String?, isAudioOnly: Boolean): String? {
    val raw = (if (isAudioOnly) acodec else vcodec)?.trim()?.lowercase() ?: return null
    if (raw.isEmpty() || raw == "none") return null
    return when {
        raw.startsWith("avc1") || raw.contains("h264") -> "H.264"
        raw.startsWith("vp9") || raw.startsWith("vp09") -> "VP9"
        raw.startsWith("av01") || raw.contains("av1") -> "AV1"
        raw.startsWith("hev1") || raw.startsWith("hvc1") || raw.contains("hevc") -> "HEVC"
        raw.startsWith("mp4a") -> "AAC"
        raw.contains("opus") -> "Opus"
        raw.contains("mp3") -> "MP3"
        else -> raw.substringBefore('.').uppercase().take(8)
    }
}

@Composable
fun MediaGrabberDialog(
    initialUrl: String = "",
    onDismiss: () -> Unit,
    onStartDownload: (url: String, filename: String?, connections: Int) -> Unit
) {
    val coroutineScope = rememberCoroutineScope()
    var urlText by remember { mutableStateOf(initialUrl) }

    val defaultFormats = remember {
        listOf(
            GrabberFormat("best", "Best Available Quality", "mp4", false, 0),
            GrabberFormat("1080p", "1080p Full HD", "mp4", false, 1080),
            GrabberFormat("720p", "720p HD", "mp4", false, 720),
            GrabberFormat("480p", "480p SD", "mp4", false, 480),
            GrabberFormat("bestaudio", "MP3 Audio (High Bitrate)", "mp3", true, 0)
        )
    }

    var formatsList by remember { mutableStateOf(defaultFormats) }
    var selectedFormat by remember { mutableStateOf(defaultFormats[0]) }
    var formatFilter by remember { mutableStateOf("all") } // "all" | "video" | "audio"

    var isInspecting by remember { mutableStateOf(false) }
    var inspectedTitle by remember { mutableStateOf<String?>(null) }
    var inspectedUploader by remember { mutableStateOf<String?>(null) }
    var inspectedThumbnail by remember { mutableStateOf<String?>(null) }
    var inspectedDuration by remember { mutableStateOf<String?>(null) }
    var errorMessage by remember { mutableStateOf<String?>(null) }

    fun inspectCurrentUrl(targetUrl: String) {
        val clean = targetUrl.trim()
        if (clean.isBlank()) return
        coroutineScope.launch {
            isInspecting = true
            errorMessage = null
            try {
                val info = withContext(Dispatchers.IO) {
                    val req = YoutubeDLRequest(clean)
                    req.addOption("--no-update")
                    val lower = clean.lowercase()
                    if (lower.contains("youtube.com") || lower.contains("youtu.be")) {
                        req.addOption("--extractor-args", "youtube:player_client=android_vr,android,tv")
                    }
                    YoutubeDL.getInstance().getInfo(req)
                }

                inspectedTitle = info.title
                inspectedUploader = info.uploader
                inspectedThumbnail = info.thumbnail
                val durSec = info.duration
                if (durSec > 0) {
                    val m = durSec / 60
                    val s = durSec % 60
                    inspectedDuration = "$m:${s.toString().padStart(2, '0')}"
                }

                val raw = info.formats
                if (!raw.isNullOrEmpty()) {
                    val parsed = raw.mapNotNull { f ->
                        val fid = f.formatId ?: return@mapNotNull null
                        val ext = (f.ext ?: "mp4").lowercase()
                        if (ext == "mhtml" || fid.startsWith("sb")) {
                            return@mapNotNull null
                        }
                        val h = f.height
                        val fps = f.fps
                        val vcodec = f.vcodec
                        val acodec = f.acodec
                        val isAudioOnly = (vcodec == "none" || vcodec.isNullOrEmpty()) && !acodec.isNullOrEmpty() && acodec != "none"
                        val isVideoOnly = (acodec == "none" || acodec.isNullOrEmpty()) && !vcodec.isNullOrEmpty() && vcodec != "none"
                        if (!isAudioOnly && h <= 0 && (vcodec == "none" || vcodec.isNullOrEmpty()) && f.format.isNullOrBlank()) {
                            return@mapNotNull null
                        }

                        val sizeMb = if (f.fileSize > 0) String.format("%.1f MB", f.fileSize / (1024.0 * 1024.0)) else null
                        val codec = shortCodecName(vcodec, acodec, isAudioOnly)

                        val label = when {
                            isAudioOnly -> {
                                val abr = f.abr
                                val bitr = if (abr > 0) "${abr}k" else "Audio"
                                listOfNotNull("Audio", bitr, codec, ext.uppercase()).joinToString(" • ")
                            }
                            h > 0 -> {
                                val resTag = if (fps > 30) "${h}p ${fps}fps" else "${h}p"
                                val muxNote = if (isVideoOnly) "+Audio" else null
                                listOfNotNull(resTag, codec, ext.uppercase(), muxNote).joinToString(" • ")
                            }
                            else -> {
                                val desc = f.format?.takeIf { it.isNotBlank() } ?: fid
                                listOfNotNull(desc, codec, ext.uppercase()).distinct().joinToString(" • ")
                            }
                        }

                        GrabberFormat(
                            id = fid,
                            label = label,
                            ext = if (isAudioOnly) ext else "mp4",
                            isAudio = isAudioOnly,
                            height = h,
                            streamUrl = f.url,
                            sizeText = sizeMb,
                            codecTag = fid
                        )
                    }.distinctBy { it.id }

                    // Keep ALL available inspected formats: video sorted by resolution/fps/mp4, then audio by bitrate/id
                    val videoFormats = parsed
                        .filter { !it.isAudio }
                        .sortedWith(
                            compareByDescending<GrabberFormat> { it.height }
                                .thenByDescending { it.label.contains("MP4") }
                                .thenByDescending { it.label.contains("H.264") }
                        )
                    val audioFormats = parsed
                        .filter { it.isAudio }
                        .sortedBy { it.label }
                    val bestAll = GrabberFormat("best", "Best Auto Quality (Video + Audio)", "mp4", false, 0, null, null, "auto")
                    val mp3Extract = GrabberFormat("bestaudio", "Best Audio -> Convert to MP3", "mp3", true, 0, null, null, "mp3")
                    val sorted = listOf(bestAll) + videoFormats + audioFormats + listOf(mp3Extract)
                    if (sorted.size > 2) {
                        formatsList = sorted
                        selectedFormat = videoFormats.firstOrNull() ?: sorted.first()
                    }
                }
            } catch (e: Throwable) {
                Timber.w(e, "Inspect error: ${e.message}")
                errorMessage = "Inspect note: Using best streams (${e.message?.take(80) ?: "Direct link mode"})"
            } finally {
                isInspecting = false
            }
        }
    }

    LaunchedEffect(Unit) {
        if (initialUrl.isNotBlank()) {
            inspectCurrentUrl(initialUrl)
        }
    }

    Dialog(onDismissRequest = onDismiss) {
        Card(
            modifier = Modifier
                .fillMaxWidth()
                .padding(vertical = 12.dp),
            shape = RoundedCornerShape(24.dp),
            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
            elevation = CardDefaults.cardElevation(defaultElevation = 8.dp)
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(20.dp)
            ) {
                // Header Row
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Box(
                            modifier = Modifier
                                .size(36.dp)
                                .clip(RoundedCornerShape(10.dp))
                                .background(
                                    Brush.verticalGradient(
                                        listOf(GlassAccentGradientStart, GlassAccentGradientEnd)
                                    )
                                ),
                            contentAlignment = Alignment.Center
                        ) {
                            Icon(
                                imageVector = Icons.Default.AutoAwesome,
                                contentDescription = null,
                                tint = Color.Yellow,
                                modifier = Modifier.size(20.dp)
                            )
                        }
                        Spacer(modifier = Modifier.width(10.dp))
                        Column {
                            Text(
                                text = "Media Grabber",
                                fontSize = 17.sp,
                                fontWeight = FontWeight.Bold,
                                color = MaterialTheme.colorScheme.onSurface
                            )
                            Text(
                                text = "Dynamic Inspection & yt-dlp 16-Stream",
                                fontSize = 11.5.sp,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                    }

                    IconButton(onClick = onDismiss, modifier = Modifier.size(32.dp)) {
                        Icon(
                            imageVector = Icons.Default.Close,
                            contentDescription = "Close",
                            tint = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                }

                Spacer(modifier = Modifier.height(14.dp))

                // URL Input Field + Inspect Button
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    OutlinedTextField(
                        value = urlText,
                        onValueChange = {
                            urlText = it
                            inspectedTitle = null
                            inspectedThumbnail = null
                        },
                        label = { Text("Video or Stream Link") },
                        placeholder = { Text("YouTube, Instagram, TikTok, etc.") },
                        singleLine = true,
                        shape = RoundedCornerShape(14.dp),
                        colors = OutlinedTextFieldDefaults.colors(
                            focusedBorderColor = PrimaryBlue,
                            focusedLabelColor = PrimaryBlue
                        ),
                        modifier = Modifier.weight(1f)
                    )

                    Button(
                        onClick = { inspectCurrentUrl(urlText) },
                        enabled = urlText.isNotBlank() && !isInspecting,
                        shape = RoundedCornerShape(14.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = Color(0xFF7C3AED),
                            contentColor = Color.White
                        ),
                        modifier = Modifier.height(54.dp)
                    ) {
                        if (isInspecting) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(18.dp),
                                color = Color.White,
                                strokeWidth = 2.dp
                            )
                        } else {
                            Icon(
                                imageVector = Icons.Default.Search,
                                contentDescription = "Inspect",
                                modifier = Modifier.size(18.dp)
                            )
                            Spacer(modifier = Modifier.width(4.dp))
                            Text("Inspect", fontSize = 12.5.sp, fontWeight = FontWeight.Bold)
                        }
                    }
                }

                // Inspected Media Card (Thumbnail, Title, Uploader)
                if (inspectedTitle != null || inspectedThumbnail != null) {
                    Spacer(modifier = Modifier.height(12.dp))
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f))
                            .padding(10.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        if (!inspectedThumbnail.isNullOrBlank()) {
                            AsyncImage(
                                model = inspectedThumbnail,
                                contentDescription = "Thumbnail",
                                contentScale = ContentScale.Crop,
                                modifier = Modifier
                                    .size(width = 72.dp, height = 48.dp)
                                    .clip(RoundedCornerShape(8.dp))
                            )
                            Spacer(modifier = Modifier.width(10.dp))
                        }

                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = inspectedTitle ?: "Online Media",
                                fontSize = 13.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = MaterialTheme.colorScheme.onSurface,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis
                            )
                            Row(
                                modifier = Modifier.padding(top = 2.dp),
                                horizontalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                if (!inspectedUploader.isNullOrBlank()) {
                                    Text(
                                        text = inspectedUploader ?: "",
                                        fontSize = 11.sp,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant
                                    )
                                }
                                if (!inspectedDuration.isNullOrBlank()) {
                                    Text(
                                        text = "• ${inspectedDuration}",
                                        fontSize = 11.sp,
                                        color = PrimaryBlue,
                                        fontWeight = FontWeight.Medium
                                    )
                                }
                            }
                        }
                    }
                }

                if (errorMessage != null) {
                    Spacer(modifier = Modifier.height(6.dp))
                    Text(
                        text = errorMessage ?: "",
                        fontSize = 11.sp,
                        color = MaterialTheme.colorScheme.error,
                        maxLines = 2
                    )
                }

                Spacer(modifier = Modifier.height(12.dp))

                val visibleFormats = when (formatFilter) {
                    "video" -> formatsList.filter { !it.isAudio }
                    "audio" -> formatsList.filter { it.isAudio }
                    else -> formatsList
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(
                        text = "Formats (${visibleFormats.size} available)",
                        fontSize = 12.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = MaterialTheme.colorScheme.onSurface
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        listOf("all" to "All", "video" to "Video", "audio" to "Audio").forEach { (key, title) ->
                            val active = formatFilter == key
                            Box(
                                modifier = Modifier
                                    .clip(RoundedCornerShape(8.dp))
                                    .background(if (active) PrimaryBlue else MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f))
                                    .clickable { formatFilter = key }
                                    .padding(horizontal = 8.dp, vertical = 3.dp)
                            ) {
                                Text(
                                    text = title,
                                    fontSize = 10.5.sp,
                                    fontWeight = if (active) FontWeight.Bold else FontWeight.Medium,
                                    color = if (active) Color.White else MaterialTheme.colorScheme.onSurfaceVariant
                                )
                            }
                        }
                    }
                }

                Spacer(modifier = Modifier.height(8.dp))

                // Scrollable Format List (shows all available video & audio formats)
                LazyColumn(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 160.dp, max = 230.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    items(visibleFormats, key = { "${it.id}_${it.label}" }) { fmt ->
                        val isSelected = selectedFormat.id == fmt.id
                        val itemShape = RoundedCornerShape(12.dp)
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(itemShape)
                                .background(
                                    if (isSelected) PrimaryBlue.copy(alpha = 0.12f)
                                    else MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.4f)
                                )
                                .border(
                                    width = if (isSelected) 1.5.dp else 1.dp,
                                    color = if (isSelected) PrimaryBlue else Color.Transparent,
                                    shape = itemShape
                                )
                                .clickable { selectedFormat = fmt }
                                .padding(horizontal = 12.dp, vertical = 8.dp)
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween
                            ) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    modifier = Modifier.weight(1f)
                                ) {
                                    Icon(
                                        imageVector = if (fmt.isAudio) Icons.Default.MusicNote else Icons.Default.Movie,
                                        contentDescription = null,
                                        tint = if (isSelected) PrimaryBlue else MaterialTheme.colorScheme.onSurfaceVariant,
                                        modifier = Modifier.size(18.dp)
                                    )
                                    Spacer(modifier = Modifier.width(8.dp))
                                    Text(
                                        text = fmt.label,
                                        fontSize = 12.5.sp,
                                        fontWeight = if (isSelected) FontWeight.Bold else FontWeight.Normal,
                                        color = if (isSelected) PrimaryBlue else MaterialTheme.colorScheme.onSurface,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                }

                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    if (fmt.codecTag != null) {
                                        Text(
                                            text = "#${fmt.codecTag}",
                                            fontSize = 10.sp,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            modifier = Modifier.padding(end = 6.dp)
                                        )
                                    }
                                    if (fmt.sizeText != null) {
                                        Text(
                                            text = fmt.sizeText,
                                            fontSize = 11.sp,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            modifier = Modifier.padding(end = 6.dp)
                                        )
                                    }
                                    if (isSelected) {
                                        Icon(
                                            imageVector = Icons.Default.Check,
                                            contentDescription = null,
                                            tint = PrimaryBlue,
                                            modifier = Modifier.size(16.dp)
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

                Spacer(modifier = Modifier.height(16.dp))

                // Download Button
                Button(
                    onClick = {
                        val clean = urlText.trim()
                        if (clean.isNotEmpty()) {
                            val sanitizedTitle = inspectedTitle
                                ?.replace("[^a-zA-Z0-9._-]".toRegex(), "_")
                                ?.take(80)
                            val qualityTag = when {
                                selectedFormat.id == "bestaudio" -> "[Audio]"
                                selectedFormat.isAudio -> "[audio_id_${selectedFormat.id}]"
                                selectedFormat.id == "best" -> "[best]"
                                selectedFormat.id.endsWith("p") && selectedFormat.height > 0 -> "[${selectedFormat.id}]"
                                selectedFormat.height > 0 -> "[${selectedFormat.height}p_id_${selectedFormat.id}]"
                                else -> "[fmt_${selectedFormat.id}]"
                            }
                            val targetExt = selectedFormat.ext.ifBlank { if (selectedFormat.isAudio) "m4a" else "mp4" }
                            val targetFilename = if (!sanitizedTitle.isNullOrBlank()) {
                                "$sanitizedTitle $qualityTag.$targetExt"
                            } else {
                                "Media_${System.currentTimeMillis()} $qualityTag.$targetExt"
                            }

                            // Pass original URL so native embedded yt-dlp & FFmpeg process it
                            onStartDownload(clean, targetFilename, 16)
                            onDismiss()
                        }
                    },
                    enabled = urlText.isNotBlank(),
                    shape = RoundedCornerShape(14.dp),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = PrimaryBlue,
                        contentColor = Color.White
                    ),
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(48.dp)
                ) {
                    Icon(imageVector = Icons.Default.Download, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(modifier = Modifier.width(8.dp))
                    Text(
                        text = "Download with ZR Accelerator (16 Streams)",
                        fontWeight = FontWeight.Bold,
                        fontSize = 13.sp
                    )
                }
            }
        }
    }
}
