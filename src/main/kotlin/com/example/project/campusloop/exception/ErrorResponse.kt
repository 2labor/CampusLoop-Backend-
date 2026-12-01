package com.example.project.campusloop.exception

import java.time.Instant

data class ErrorResponse(
    val status: Int,
    val code: String,
    val message: String,
    val timestamp: Instant = Instant.now(),
    val fieldErrors: Map<String, String>? = null
)
