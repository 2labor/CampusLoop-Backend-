package com.example.project.campusloop.domain.dto

import java.time.Instant
import java.util.UUID

data class FeedPostResponse(
    val id: UUID,
    val title: String? = null,
    val content: String,
    val attachmentResponse: List<AttachmentResponse> = emptyList(),
    val groupName: String,
    val groupId: UUID,
    val isAnonymous: Boolean,
    val authorId: UUID? = null,
    val authorName: String? = null,
    val createdAt: Instant,
    val updatedAt: Instant
)