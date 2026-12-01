package com.example.project.campusloop.domain.dto

data class DirectMessageNotification(
    val channelId: Long,
    val senderName: String,
    val message: String
)
