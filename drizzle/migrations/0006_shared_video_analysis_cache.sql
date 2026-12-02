CREATE TABLE public.video_analysis_cache (
  video_id text PRIMARY KEY,
  status text NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'ready', 'failed')),
  analysis jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT video_analysis_cache_ready_has_analysis CHECK (status <> 'ready' OR analysis IS NOT NULL)
);
GRANT ALL ON public.video_analysis_cache TO service_role;
ALTER TABLE public.video_analysis_cache ENABLE ROW LEVEL SECURITY;

WITH extracted AS (
  SELECT
    COALESCE(
      (regexp_match(video_url, 'youtu\.be/([A-Za-z0-9_-]{11})'))[1],
      (regexp_match(video_url, 'youtube(-nocookie)?\.com/(watch\?[^#]*[?&]v=|embed/|v/|shorts/|live/)([A-Za-z0-9_-]{11})'))[3]
    ) AS video_id,
    video_title,
    duration,
    summary,
    notes,
    transcript,
    created_at
  FROM public.video_analyses
), latest AS (
  SELECT DISTINCT ON (video_id)
    video_id,
    jsonb_build_object(
      'title', video_title,
      'duration', duration,
      'summary', COALESCE(summary, '[]'::jsonb),
      'notes', COALESCE(notes, '[]'::jsonb),
      'transcript', COALESCE(transcript, '[]'::jsonb)
    ) AS analysis,
    created_at
  FROM extracted
  WHERE video_id IS NOT NULL
  ORDER BY video_id, created_at DESC
)
INSERT INTO public.video_analysis_cache (video_id, status, analysis, updated_at)
SELECT video_id, 'ready', analysis, created_at
FROM latest
ON CONFLICT (video_id) DO NOTHING;