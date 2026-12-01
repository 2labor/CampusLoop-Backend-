package com.example.project.campusloop.controller

import com.example.project.campusloop.domain.dto.FeedPostResponse
import com.example.project.campusloop.domain.mapper.PostMapper
import com.example.project.campusloop.service.PostService
import org.springframework.data.domain.PageRequest
import org.springframework.data.domain.Slice
import org.springframework.http.ResponseEntity
import org.springframework.security.core.annotation.AuthenticationPrincipal
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.RestController
import java.util.UUID

@RestController
@RequestMapping("/api/v1/posts")
class PostFeedController(
    private val service: PostService,
    private val mapper: PostMapper
) {

    @GetMapping("/feed")
    fun getUserGroupsFeed(
        @AuthenticationPrincipal userId: UUID,
        @RequestParam(defaultValue = "0") page: Int,
        @RequestParam(defaultValue = "20") size: Int
    ): ResponseEntity<Slice<FeedPostResponse>> {
        val pageable = PageRequest.of(page.coerceAtLeast(0), size.coerceIn(1, 50))
        val postsSlice = service.getUserGroupsFeed(userId, pageable)
        return ResponseEntity.ok(postsSlice.map(mapper::toFeedResponse))
    }
}