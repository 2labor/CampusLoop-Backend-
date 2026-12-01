package com.example.project.campusloop.repository

import com.example.project.campusloop.domain.entity.Group
import com.example.project.campusloop.domain.entity.Post
import org.springframework.data.domain.Pageable
import org.springframework.data.domain.Slice
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Query
import org.springframework.data.repository.query.Param
import java.util.UUID

interface PostRepository : JpaRepository<Post, UUID> {
    fun findAllByGroupOrderByCreatedAtDesc(group: Group, pageable: Pageable): Slice<Post>

    @Query(
        """
        SELECT p FROM Post p
        JOIN FETCH p.author
        JOIN FETCH p.group g
        WHERE g.id IN (
            SELECT gm.group.id FROM GroupMember gm
            WHERE gm.user.id = :userId
        )
        ORDER BY p.createdAt DESC
        """
    )
    fun findFeedPostsByUserId(
        @Param("userId") userId: UUID,
        pageable: Pageable
    ): Slice<Post>
}