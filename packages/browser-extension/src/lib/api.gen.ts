/**
 * Generated from ../web/openapi/api.json by lc-openapi-typescript. Do not edit; regenerate
 * with `pnpm generate:api` after the API changes.
 */

export interface paths {
    "/me": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** The key owner and the channels they can upload to */
        get: operations["me"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/channels/{channelId}/series": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List a channel’s series */
        get: operations["listSeries"];
        put?: never;
        /** Create a series */
        post: operations["createSeries"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/channels/{channelId}/speakers": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List a channel’s speakers */
        get: operations["listSpeakers"];
        put?: never;
        /** Create a speaker */
        post: operations["createSpeaker"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/channels/{channelId}/uploads/find-duplicates": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Find uploads that may already be these files
         * @description Checks up to 100 candidates (for example, videos about to be imported from another platform) against the channel’s uploads by title, publish date, length and file name. Candidates with no match are left out. Changes nothing; it is a POST only because the candidate list is too long for a URL.
         */
        post: operations["findDuplicates"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/channels/{channelId}/uploads": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Create an upload and start its multipart file upload
         * @description Creates the upload with its metadata and returns presigned URLs for each part of the file. PUT the parts, then call complete. An upload that is never completed is deleted after two days.
         */
        post: operations["createUpload"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/channels/{channelId}/uploads/{uploadId}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get an upload and its processing status */
        get: operations["getUpload"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * Change an upload’s metadata or series
         * @description Only the fields you send change. The metadata and the series move are applied together: if either is rejected, nothing changes.
         */
        patch: operations["updateUpload"];
        trace?: never;
    };
    "/channels/{channelId}/uploads/{uploadId}/thumbnail": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Start uploading a custom thumbnail
         * @description Only before the upload is completed. PUT the parts, then call thumbnail/complete.
         */
        post: operations["createThumbnail"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/channels/{channelId}/uploads/{uploadId}/thumbnail/complete": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Finish the thumbnail upload
         * @description Safe to retry: completing a handle that already completed returns the same result without completing it again.
         */
        post: operations["completeThumbnail"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/channels/{channelId}/uploads/{uploadId}/thumbnail/abort": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Cancel the thumbnail upload
         * @description The upload itself is kept and gets generated thumbnails instead. Returns 409 if the thumbnail upload was already completed.
         */
        post: operations["abortThumbnail"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/channels/{channelId}/uploads/{uploadId}/complete": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Finish the file upload and start processing
         * @description Safe to retry: completing a handle that already completed returns the same result without completing it again.
         */
        post: operations["completeUpload"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/channels/{channelId}/uploads/{uploadId}/abort": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Cancel the file upload and delete the upload
         * @description Safe to retry: while the delete is still running, a retry succeeds again. Once the upload is gone, a retry returns 404. Returns 409 if the file upload was already completed.
         */
        post: operations["abortUpload"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/channels/{channelId}/uploads/{uploadId}/speaker-labels": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List the transcript’s speaker labels */
        get: operations["getSpeakerLabels"];
        /** Attribute speaker labels to channel speakers */
        put: operations["setSpeakerLabels"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/channels/{channelId}/uploads/{uploadId}/primary-speaker": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /** Attribute the longest-speaking label to a speaker */
        put: operations["setPrimarySpeaker"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
}
export type webhooks = Record<string, never>;
export interface components {
    schemas: {
        /** @enum {string} */
        SeriesVisibility: "PUBLIC" | "UNLISTED";
        /** @enum {string} */
        UploadVisibility: "PUBLIC" | "PRIVATE" | "UNLISTED";
        /** @enum {string} */
        UploadLicense: "STANDARD" | "PUBLIC_DOMAIN" | "CC_BY" | "CC_BY_SA" | "CC_BY_NC" | "CC_BY_NC_SA" | "CC_BY_ND" | "CC_BY_NC_ND" | "CC0";
        /** @description Names one multipart upload. Send it back unchanged to complete or abort. */
        MultipartHandle: {
            id: string;
            key: string;
        };
        Me: {
            username: string | null;
            channels: components["schemas"]["Channel"][];
        };
        Channel: {
            /** Format: uuid */
            id: string;
            name: string;
            slug: string;
        };
        /**
         * Unauthorized error (401)
         * @description The error information
         * @example {
         *       "code": "UNAUTHORIZED",
         *       "message": "Unauthorized",
         *       "issues": []
         *     }
         */
        "error.UNAUTHORIZED": {
            /**
             * @description The error message
             * @example Unauthorized
             */
            message: string;
            /**
             * @description The error code
             * @example UNAUTHORIZED
             */
            code: string;
            /**
             * @description An array of issues that were responsible for the error
             * @example []
             */
            issues?: {
                message: string;
            }[];
        };
        /**
         * Forbidden error (403)
         * @description The error information
         * @example {
         *       "code": "FORBIDDEN",
         *       "message": "Forbidden",
         *       "issues": []
         *     }
         */
        "error.FORBIDDEN": {
            /**
             * @description The error message
             * @example Forbidden
             */
            message: string;
            /**
             * @description The error code
             * @example FORBIDDEN
             */
            code: string;
            /**
             * @description An array of issues that were responsible for the error
             * @example []
             */
            issues?: {
                message: string;
            }[];
        };
        /**
         * Too many requests error (429)
         * @description The error information
         * @example {
         *       "code": "TOO_MANY_REQUESTS",
         *       "message": "Too many requests",
         *       "issues": []
         *     }
         */
        "error.TOO_MANY_REQUESTS": {
            /**
             * @description The error message
             * @example Too many requests
             */
            message: string;
            /**
             * @description The error code
             * @example TOO_MANY_REQUESTS
             */
            code: string;
            /**
             * @description An array of issues that were responsible for the error
             * @example []
             */
            issues?: {
                message: string;
            }[];
        };
        /**
         * Internal server error error (500)
         * @description The error information
         * @example {
         *       "code": "INTERNAL_SERVER_ERROR",
         *       "message": "Internal server error",
         *       "issues": []
         *     }
         */
        "error.INTERNAL_SERVER_ERROR": {
            /**
             * @description The error message
             * @example Internal server error
             */
            message: string;
            /**
             * @description The error code
             * @example INTERNAL_SERVER_ERROR
             */
            code: string;
            /**
             * @description An array of issues that were responsible for the error
             * @example []
             */
            issues?: {
                message: string;
            }[];
        };
        Series: {
            /** Format: uuid */
            id: string;
            title: string;
            visibility: components["schemas"]["SeriesVisibility"];
            uploadCount: number;
        };
        /**
         * Bad request error (400)
         * @description The error information
         * @example {
         *       "code": "BAD_REQUEST",
         *       "message": "Bad request",
         *       "issues": []
         *     }
         */
        "error.BAD_REQUEST": {
            /**
             * @description The error message
             * @example Bad request
             */
            message: string;
            /**
             * @description The error code
             * @example BAD_REQUEST
             */
            code: string;
            /**
             * @description An array of issues that were responsible for the error
             * @example []
             */
            issues?: {
                message: string;
            }[];
        };
        /**
         * Not found error (404)
         * @description The error information
         * @example {
         *       "code": "NOT_FOUND",
         *       "message": "Not found",
         *       "issues": []
         *     }
         */
        "error.NOT_FOUND": {
            /**
             * @description The error message
             * @example Not found
             */
            message: string;
            /**
             * @description The error code
             * @example NOT_FOUND
             */
            code: string;
            /**
             * @description An array of issues that were responsible for the error
             * @example []
             */
            issues?: {
                message: string;
            }[];
        };
        /**
         * Conflict error (409)
         * @description The error information
         * @example {
         *       "code": "CONFLICT",
         *       "message": "Conflict",
         *       "issues": []
         *     }
         */
        "error.CONFLICT": {
            /**
             * @description The error message
             * @example Conflict
             */
            message: string;
            /**
             * @description The error code
             * @example CONFLICT
             */
            code: string;
            /**
             * @description An array of issues that were responsible for the error
             * @example []
             */
            issues?: {
                message: string;
            }[];
        };
        /**
         * Unprocessable content error (422)
         * @description The error information
         * @example {
         *       "code": "UNPROCESSABLE_CONTENT",
         *       "message": "Unprocessable content",
         *       "issues": []
         *     }
         */
        "error.UNPROCESSABLE_CONTENT": {
            /**
             * @description The error message
             * @example Unprocessable content
             */
            message: string;
            /**
             * @description The error code
             * @example UNPROCESSABLE_CONTENT
             */
            code: string;
            /**
             * @description An array of issues that were responsible for the error
             * @example []
             */
            issues?: {
                message: string;
            }[];
        };
        Speaker: {
            /** Format: uuid */
            id: string;
            name: string;
            slug: string;
        };
        DuplicateMatches: {
            matches: components["schemas"]["DuplicateMatch"][];
        };
        DuplicateMatch: {
            key: string;
            /** Format: uuid */
            uploadId: string;
            title: string | null;
            /**
             * @description `exact`: same title and publish date, and the same length or file name. `likely`: close enough to check by hand.
             * @enum {string}
             */
            confidence: "exact" | "likely";
        };
        CreatedUpload: {
            upload: {
                /** Format: uuid */
                id: string;
                /** Format: uuid */
                channelId: string;
                /** Format: uri */
                watchUrl: string;
            };
            multipart: components["schemas"]["Multipart"];
        };
        Multipart: {
            id: string;
            key: string;
            /** @description Bytes per part. Split the file into parts of this size; the last part may be smaller. */
            partSize: number;
            /** @description One presigned URL per part, in order. PUT each part to its URL and keep the ETag response header. URLs expire after 12 hours. */
            partUrls: string[];
        };
        /**
         * Service unavailable error (503)
         * @description The error information
         * @example {
         *       "code": "SERVICE_UNAVAILABLE",
         *       "message": "Service unavailable",
         *       "issues": []
         *     }
         */
        "error.SERVICE_UNAVAILABLE": {
            /**
             * @description The error message
             * @example Service unavailable
             */
            message: string;
            /**
             * @description The error code
             * @example SERVICE_UNAVAILABLE
             */
            code: string;
            /**
             * @description An array of issues that were responsible for the error
             * @example []
             */
            issues?: {
                message: string;
            }[];
        };
        Upload: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            channelId: string;
            title: string | null;
            description: string | null;
            license: components["schemas"]["UploadLicense"];
            /** @description What the upload is visible as once live. While a schedule is set it is held private until `scheduledPublishAt`. */
            visibility: components["schemas"]["UploadVisibility"];
            /** Format: date-time */
            publishedAt: string;
            scheduledPublishAt: string | null;
            commentsEnabled: boolean;
            downloadsEnabled: boolean;
            series: {
                /** Format: uuid */
                id: string;
                title: string;
            } | null;
            thumbnailUrl: string | null;
            /** Format: uri */
            watchUrl: string;
            /**
             * @description `uploading` until the file is completed, `processing` while it is transcoded and transcribed, then `ready`.
             * @enum {string}
             */
            status: "uploading" | "processing" | "ready";
            /** @description True once transcript paragraphs exist, so speaker labels can be read and attributed. Paragraphs can land a few minutes after `status` becomes `ready`. Media with no audio track, such as a silent screen recording, never gets a transcript. */
            transcriptReady: boolean;
            transcoding: {
                progress: number | null;
                finishedAt: string | null;
            };
            transcription: {
                progress: number | null;
                finishedAt: string | null;
            };
        };
        CreatedThumbnail: {
            multipart: components["schemas"]["Multipart"];
        };
        UploadRef: {
            upload: {
                /** Format: uuid */
                id: string;
            };
        };
        SpeakerLabels: {
            transcriptReady: boolean;
            labels: components["schemas"]["SpeakerLabel"][];
        };
        /** @description One diarized voice in the transcript, longest-speaking first. */
        SpeakerLabel: {
            label: string;
            speakingSeconds: number;
            paragraphCount: number;
            speaker: {
                /** Format: uuid */
                id: string;
                name: string;
            } | null;
        };
        PrimarySpeaker: {
            primaryLabel: string;
            transcriptReady: boolean;
            labels: components["schemas"]["SpeakerLabel"][];
        };
    };
    responses: never;
    parameters: never;
    requestBodies: never;
    headers: never;
    pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
    me: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Me"];
                };
            };
            /** @description Missing, invalid, revoked or expired credential. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNAUTHORIZED"];
                };
            };
            /** @description The credential lacks the scope, or its owner lacks the channel permission. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.FORBIDDEN"];
                };
            };
            /** @description Too many requests; wait for the seconds in Retry-After. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.TOO_MANY_REQUESTS"];
                };
            };
            /** @description Something went wrong on our side. */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.INTERNAL_SERVER_ERROR"];
                };
            };
        };
    };
    listSeries: {
        parameters: {
            query?: {
                q?: string;
            };
            header?: never;
            path: {
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                channelId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        series: components["schemas"]["Series"][];
                    };
                };
            };
            /** @description The request failed validation; see `issues`. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.BAD_REQUEST"];
                };
            };
            /** @description Missing, invalid, revoked or expired credential. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNAUTHORIZED"];
                };
            };
            /** @description The credential lacks the scope, or its owner lacks the channel permission. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.FORBIDDEN"];
                };
            };
            /** @description Not found, or outside the channels this credential may use. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.NOT_FOUND"];
                };
            };
            /** @description Too many requests; wait for the seconds in Retry-After. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.TOO_MANY_REQUESTS"];
                };
            };
            /** @description Something went wrong on our side. */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.INTERNAL_SERVER_ERROR"];
                };
            };
        };
    };
    createSeries: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                channelId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    title: string;
                    visibility?: components["schemas"]["SeriesVisibility"];
                    /**
                     * Format: uuid
                     * @description A UUID you generate once per operation and resend unchanged on every retry of it. A retry with the same key returns the original result instead of creating a duplicate. Keys expire after 24 hours.
                     */
                    idempotencyKey?: string;
                };
            };
        };
        responses: {
            /** @description Successful response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        series: components["schemas"]["Series"];
                    };
                };
            };
            /** @description The request failed validation; see `issues`. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.BAD_REQUEST"];
                };
            };
            /** @description Missing, invalid, revoked or expired credential. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNAUTHORIZED"];
                };
            };
            /** @description The credential lacks the scope, or its owner lacks the channel permission. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.FORBIDDEN"];
                };
            };
            /** @description Not found, or outside the channels this credential may use. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.NOT_FOUND"];
                };
            };
            /** @description Conflicts with the current state (for example, a request with the same idempotencyKey is still running). */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.CONFLICT"];
                };
            };
            /** @description Well-formed but can’t be applied (for example, an idempotencyKey reused for a different request). */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNPROCESSABLE_CONTENT"];
                };
            };
            /** @description Too many requests; wait for the seconds in Retry-After. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.TOO_MANY_REQUESTS"];
                };
            };
            /** @description Something went wrong on our side. */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.INTERNAL_SERVER_ERROR"];
                };
            };
        };
    };
    listSpeakers: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                channelId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        speakers: components["schemas"]["Speaker"][];
                    };
                };
            };
            /** @description The request failed validation; see `issues`. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.BAD_REQUEST"];
                };
            };
            /** @description Missing, invalid, revoked or expired credential. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNAUTHORIZED"];
                };
            };
            /** @description The credential lacks the scope, or its owner lacks the channel permission. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.FORBIDDEN"];
                };
            };
            /** @description Not found, or outside the channels this credential may use. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.NOT_FOUND"];
                };
            };
            /** @description Too many requests; wait for the seconds in Retry-After. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.TOO_MANY_REQUESTS"];
                };
            };
            /** @description Something went wrong on our side. */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.INTERNAL_SERVER_ERROR"];
                };
            };
        };
    };
    createSpeaker: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                channelId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    name: string;
                    /**
                     * Format: uuid
                     * @description A UUID you generate once per operation and resend unchanged on every retry of it. A retry with the same key returns the original result instead of creating a duplicate. Keys expire after 24 hours.
                     */
                    idempotencyKey?: string;
                };
            };
        };
        responses: {
            /** @description Successful response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        speaker: components["schemas"]["Speaker"];
                    };
                };
            };
            /** @description The request failed validation; see `issues`. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.BAD_REQUEST"];
                };
            };
            /** @description Missing, invalid, revoked or expired credential. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNAUTHORIZED"];
                };
            };
            /** @description The credential lacks the scope, or its owner lacks the channel permission. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.FORBIDDEN"];
                };
            };
            /** @description Not found, or outside the channels this credential may use. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.NOT_FOUND"];
                };
            };
            /** @description Conflicts with the current state (for example, a request with the same idempotencyKey is still running). */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.CONFLICT"];
                };
            };
            /** @description Well-formed but can’t be applied (for example, an idempotencyKey reused for a different request). */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNPROCESSABLE_CONTENT"];
                };
            };
            /** @description Too many requests; wait for the seconds in Retry-After. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.TOO_MANY_REQUESTS"];
                };
            };
            /** @description Something went wrong on our side. */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.INTERNAL_SERVER_ERROR"];
                };
            };
        };
    };
    findDuplicates: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                channelId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    candidates: {
                        /** @description Your identifier for this candidate (for example, the source platform’s video id). Matches come back under it. */
                        key: string;
                        title: string;
                        /**
                         * Format: date-time
                         * @description ISO 8601 date-time with an offset or Z.
                         */
                        publishedAt: string;
                        lengthSeconds?: number;
                        fileName?: string;
                    }[];
                };
            };
        };
        responses: {
            /** @description Successful response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DuplicateMatches"];
                };
            };
            /** @description The request failed validation; see `issues`. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.BAD_REQUEST"];
                };
            };
            /** @description Missing, invalid, revoked or expired credential. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNAUTHORIZED"];
                };
            };
            /** @description The credential lacks the scope, or its owner lacks the channel permission. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.FORBIDDEN"];
                };
            };
            /** @description Not found, or outside the channels this credential may use. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.NOT_FOUND"];
                };
            };
            /** @description Too many requests; wait for the seconds in Retry-After. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.TOO_MANY_REQUESTS"];
                };
            };
            /** @description Something went wrong on our side. */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.INTERNAL_SERVER_ERROR"];
                };
            };
        };
    };
    createUpload: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                channelId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    title: string;
                    description?: string;
                    fileName?: string;
                    mimeType: string;
                    sizeBytes: number;
                    /**
                     * Format: date-time
                     * @description ISO 8601 date-time with an offset or Z.
                     */
                    publishedAt?: string;
                    visibility?: components["schemas"]["UploadVisibility"];
                    license?: components["schemas"]["UploadLicense"];
                    commentsEnabled?: boolean;
                    downloadsEnabled?: boolean;
                    /** @description Publish at this time instead of now. Until then the upload is private; at this time it takes `visibility` (Public or Unlisted; Public if omitted). */
                    scheduledPublishAt?: string | null;
                    seriesId?: string | null;
                    /**
                     * Format: uuid
                     * @description A UUID you generate once per operation and resend unchanged on every retry of it. A retry with the same key returns the original result instead of creating a duplicate. Keys expire after 24 hours.
                     */
                    idempotencyKey?: string;
                };
            };
        };
        responses: {
            /** @description Successful response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CreatedUpload"];
                };
            };
            /** @description The request failed validation; see `issues`. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.BAD_REQUEST"];
                };
            };
            /** @description Missing, invalid, revoked or expired credential. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNAUTHORIZED"];
                };
            };
            /** @description The credential lacks the scope, or its owner lacks the channel permission. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.FORBIDDEN"];
                };
            };
            /** @description Not found, or outside the channels this credential may use. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.NOT_FOUND"];
                };
            };
            /** @description Conflicts with the current state (for example, a request with the same idempotencyKey is still running). */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.CONFLICT"];
                };
            };
            /** @description Well-formed but can’t be applied (for example, an idempotencyKey reused for a different request). */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNPROCESSABLE_CONTENT"];
                };
            };
            /** @description Too many requests; wait for the seconds in Retry-After. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.TOO_MANY_REQUESTS"];
                };
            };
            /** @description Something went wrong on our side. */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.INTERNAL_SERVER_ERROR"];
                };
            };
            /** @description Scheduling the publish failed; the message says whether anything was saved. Try again. */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.SERVICE_UNAVAILABLE"];
                };
            };
        };
    };
    getUpload: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                channelId: string;
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                uploadId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        upload: components["schemas"]["Upload"];
                    };
                };
            };
            /** @description The request failed validation; see `issues`. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.BAD_REQUEST"];
                };
            };
            /** @description Missing, invalid, revoked or expired credential. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNAUTHORIZED"];
                };
            };
            /** @description The credential lacks the scope, or its owner lacks the channel permission. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.FORBIDDEN"];
                };
            };
            /** @description Not found, or outside the channels this credential may use. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.NOT_FOUND"];
                };
            };
            /** @description Too many requests; wait for the seconds in Retry-After. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.TOO_MANY_REQUESTS"];
                };
            };
            /** @description Something went wrong on our side. */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.INTERNAL_SERVER_ERROR"];
                };
            };
        };
    };
    updateUpload: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                channelId: string;
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                uploadId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    title?: string;
                    description?: string;
                    /**
                     * Format: date-time
                     * @description ISO 8601 date-time with an offset or Z.
                     */
                    publishedAt?: string;
                    visibility?: components["schemas"]["UploadVisibility"];
                    license?: components["schemas"]["UploadLicense"];
                    commentsEnabled?: boolean;
                    downloadsEnabled?: boolean;
                    scheduledPublishAt?: string | null;
                    /** @description Move the upload into this series; null removes it. */
                    seriesId?: string | null;
                };
            };
        };
        responses: {
            /** @description Successful response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        upload: components["schemas"]["Upload"];
                    };
                };
            };
            /** @description The request failed validation; see `issues`. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.BAD_REQUEST"];
                };
            };
            /** @description Missing, invalid, revoked or expired credential. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNAUTHORIZED"];
                };
            };
            /** @description The credential lacks the scope, or its owner lacks the channel permission. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.FORBIDDEN"];
                };
            };
            /** @description Not found, or outside the channels this credential may use. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.NOT_FOUND"];
                };
            };
            /** @description Too many requests; wait for the seconds in Retry-After. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.TOO_MANY_REQUESTS"];
                };
            };
            /** @description Something went wrong on our side. */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.INTERNAL_SERVER_ERROR"];
                };
            };
            /** @description Scheduling the publish failed; the message says whether anything was saved. Try again. */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.SERVICE_UNAVAILABLE"];
                };
            };
        };
    };
    createThumbnail: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                channelId: string;
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                uploadId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    /** @enum {string} */
                    mimeType: "image/jpeg" | "image/png" | "image/webp";
                    sizeBytes: number;
                    /**
                     * Format: uuid
                     * @description A UUID you generate once per operation and resend unchanged on every retry of it. A retry with the same key returns the original result instead of creating a duplicate. Keys expire after 24 hours.
                     */
                    idempotencyKey?: string;
                };
            };
        };
        responses: {
            /** @description Successful response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CreatedThumbnail"];
                };
            };
            /** @description The request failed validation; see `issues`. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.BAD_REQUEST"];
                };
            };
            /** @description Missing, invalid, revoked or expired credential. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNAUTHORIZED"];
                };
            };
            /** @description The credential lacks the scope, or its owner lacks the channel permission. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.FORBIDDEN"];
                };
            };
            /** @description Not found, or outside the channels this credential may use. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.NOT_FOUND"];
                };
            };
            /** @description Conflicts with the current state (for example, a request with the same idempotencyKey is still running). */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.CONFLICT"];
                };
            };
            /** @description Well-formed but can’t be applied (for example, an idempotencyKey reused for a different request). */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNPROCESSABLE_CONTENT"];
                };
            };
            /** @description Too many requests; wait for the seconds in Retry-After. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.TOO_MANY_REQUESTS"];
                };
            };
            /** @description Something went wrong on our side. */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.INTERNAL_SERVER_ERROR"];
                };
            };
        };
    };
    completeThumbnail: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                channelId: string;
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                uploadId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    multipart: components["schemas"]["MultipartHandle"];
                    /** @description The ETag of each part, in part order, as returned by its PUT. Quotes are optional. */
                    partETags: string[];
                };
            };
        };
        responses: {
            /** @description Successful response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["UploadRef"];
                };
            };
            /** @description The request failed validation; see `issues`. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.BAD_REQUEST"];
                };
            };
            /** @description Missing, invalid, revoked or expired credential. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNAUTHORIZED"];
                };
            };
            /** @description The credential lacks the scope, or its owner lacks the channel permission. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.FORBIDDEN"];
                };
            };
            /** @description Not found, or outside the channels this credential may use. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.NOT_FOUND"];
                };
            };
            /** @description Too many requests; wait for the seconds in Retry-After. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.TOO_MANY_REQUESTS"];
                };
            };
            /** @description Something went wrong on our side. */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.INTERNAL_SERVER_ERROR"];
                };
            };
        };
    };
    abortThumbnail: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                channelId: string;
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                uploadId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    multipart: components["schemas"]["MultipartHandle"];
                };
            };
        };
        responses: {
            /** @description Successful response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["UploadRef"];
                };
            };
            /** @description The request failed validation; see `issues`. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.BAD_REQUEST"];
                };
            };
            /** @description Missing, invalid, revoked or expired credential. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNAUTHORIZED"];
                };
            };
            /** @description The credential lacks the scope, or its owner lacks the channel permission. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.FORBIDDEN"];
                };
            };
            /** @description Not found, or outside the channels this credential may use. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.NOT_FOUND"];
                };
            };
            /** @description Conflicts with the current state (for example, a request with the same idempotencyKey is still running). */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.CONFLICT"];
                };
            };
            /** @description Too many requests; wait for the seconds in Retry-After. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.TOO_MANY_REQUESTS"];
                };
            };
            /** @description Something went wrong on our side. */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.INTERNAL_SERVER_ERROR"];
                };
            };
        };
    };
    completeUpload: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                channelId: string;
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                uploadId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    multipart: components["schemas"]["MultipartHandle"];
                    /** @description The ETag of each part, in part order, as returned by its PUT. Quotes are optional. */
                    partETags: string[];
                };
            };
        };
        responses: {
            /** @description Successful response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["UploadRef"];
                };
            };
            /** @description The request failed validation; see `issues`. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.BAD_REQUEST"];
                };
            };
            /** @description Missing, invalid, revoked or expired credential. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNAUTHORIZED"];
                };
            };
            /** @description The credential lacks the scope, or its owner lacks the channel permission. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.FORBIDDEN"];
                };
            };
            /** @description Not found, or outside the channels this credential may use. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.NOT_FOUND"];
                };
            };
            /** @description Too many requests; wait for the seconds in Retry-After. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.TOO_MANY_REQUESTS"];
                };
            };
            /** @description Something went wrong on our side. */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.INTERNAL_SERVER_ERROR"];
                };
            };
        };
    };
    abortUpload: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                channelId: string;
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                uploadId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    multipart: components["schemas"]["MultipartHandle"];
                };
            };
        };
        responses: {
            /** @description Successful response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["UploadRef"];
                };
            };
            /** @description The request failed validation; see `issues`. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.BAD_REQUEST"];
                };
            };
            /** @description Missing, invalid, revoked or expired credential. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNAUTHORIZED"];
                };
            };
            /** @description The credential lacks the scope, or its owner lacks the channel permission. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.FORBIDDEN"];
                };
            };
            /** @description Not found, or outside the channels this credential may use. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.NOT_FOUND"];
                };
            };
            /** @description Conflicts with the current state (for example, a request with the same idempotencyKey is still running). */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.CONFLICT"];
                };
            };
            /** @description Too many requests; wait for the seconds in Retry-After. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.TOO_MANY_REQUESTS"];
                };
            };
            /** @description Something went wrong on our side. */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.INTERNAL_SERVER_ERROR"];
                };
            };
        };
    };
    getSpeakerLabels: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                channelId: string;
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                uploadId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SpeakerLabels"];
                };
            };
            /** @description The request failed validation; see `issues`. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.BAD_REQUEST"];
                };
            };
            /** @description Missing, invalid, revoked or expired credential. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNAUTHORIZED"];
                };
            };
            /** @description The credential lacks the scope, or its owner lacks the channel permission. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.FORBIDDEN"];
                };
            };
            /** @description Not found, or outside the channels this credential may use. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.NOT_FOUND"];
                };
            };
            /** @description Too many requests; wait for the seconds in Retry-After. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.TOO_MANY_REQUESTS"];
                };
            };
            /** @description Something went wrong on our side. */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.INTERNAL_SERVER_ERROR"];
                };
            };
        };
    };
    setSpeakerLabels: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                channelId: string;
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                uploadId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    labels: {
                        label: string;
                        /** @description The channel speaker; null clears the label's speaker. */
                        speakerId: string | null;
                    }[];
                };
            };
        };
        responses: {
            /** @description Successful response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SpeakerLabels"];
                };
            };
            /** @description The request failed validation; see `issues`. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.BAD_REQUEST"];
                };
            };
            /** @description Missing, invalid, revoked or expired credential. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNAUTHORIZED"];
                };
            };
            /** @description The credential lacks the scope, or its owner lacks the channel permission. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.FORBIDDEN"];
                };
            };
            /** @description Not found, or outside the channels this credential may use. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.NOT_FOUND"];
                };
            };
            /** @description Conflicts with the current state (for example, a request with the same idempotencyKey is still running). */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.CONFLICT"];
                };
            };
            /** @description Well-formed but can’t be applied (for example, an idempotencyKey reused for a different request). */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNPROCESSABLE_CONTENT"];
                };
            };
            /** @description Too many requests; wait for the seconds in Retry-After. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.TOO_MANY_REQUESTS"];
                };
            };
            /** @description Something went wrong on our side. */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.INTERNAL_SERVER_ERROR"];
                };
            };
        };
    };
    setPrimarySpeaker: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                channelId: string;
                /** @description A UUID, or its short form as shown in lets.church URLs. */
                uploadId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    /** @description A UUID, or its short form as shown in lets.church URLs. */
                    speakerId: string;
                };
            };
        };
        responses: {
            /** @description Successful response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PrimarySpeaker"];
                };
            };
            /** @description The request failed validation; see `issues`. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.BAD_REQUEST"];
                };
            };
            /** @description Missing, invalid, revoked or expired credential. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNAUTHORIZED"];
                };
            };
            /** @description The credential lacks the scope, or its owner lacks the channel permission. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.FORBIDDEN"];
                };
            };
            /** @description Not found, or outside the channels this credential may use. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.NOT_FOUND"];
                };
            };
            /** @description Conflicts with the current state (for example, a request with the same idempotencyKey is still running). */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.CONFLICT"];
                };
            };
            /** @description Well-formed but can’t be applied (for example, an idempotencyKey reused for a different request). */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.UNPROCESSABLE_CONTENT"];
                };
            };
            /** @description Too many requests; wait for the seconds in Retry-After. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.TOO_MANY_REQUESTS"];
                };
            };
            /** @description Something went wrong on our side. */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["error.INTERNAL_SERVER_ERROR"];
                };
            };
        };
    };
}
