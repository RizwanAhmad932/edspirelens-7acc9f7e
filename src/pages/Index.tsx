import { useState, useEffect, useRef, useCallback, Suspense, memo } from "react";
import { lazyRetry } from "@/lib/lazyRetry";
import { Sparkles, Loader2, LogOut, Shield, TrendingUp, CalendarDays, X } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAppLogo } from "@/hooks/use-app-logo";
import VideoInput from "@/components/VideoInput";
import YouTubeSearch from "@/components/YouTubeSearch";
import YouTubeEmbed, { YouTubeEmbedHandle, extractVideoId } from "@/components/YouTubeEmbed";
import AudioPlayer from "@/components/AudioPlayer";
import HistorySection from "@/components/HistorySection";
import ThemeToggle from "@/components/ThemeToggle";
import AdBanner, { AdPopup } from "@/components/AdBanner";
import { MiniMascot } from "@/components/MascotAvatar";
import InstallButton from "@/components/InstallButton";
import DueTodayDeck from "@/components/DueTodayDeck";
import SimulatedOverlay from "@/components/SimulatedOverlay";
import AIQuizCompanion from "@/components/AIQuizCompanion";
import { Button } from "@/components/ui/button";
import {
  analyzeVideo,
  generateQuiz,
  generateFlashcards,
  fetchHistory,
  getCachedHistory,
  updateQuizScore,
  VideoAnalysis,
  QuizQuestion,
  Flashcard,
} from "@/lib/mockData";

const FloatingLens = lazyRetry(() => import("@/components/FloatingLens"), "FloatingLens");
const AppDrawer = lazyRetry(() => import("@/components/AppDrawer"), "AppDrawer");
const TutorialOverlay = lazyRetry(() => import("@/components/TutorialOverlay"), "TutorialOverlay");
import { shouldShowTutorial } from "@/lib/tutorial";

interface PreviewVideo {
  url: string;
  title: string;
  channel?: string;
  thumbnail?: string;
}

const Index = () => {
  const [isLoading, setIsLoading] = useState(false);
  const [lensOpen, setLensOpen] = useState(false);
  const [overlayMode, setOverlayMode] = useState(false);
  const [selectedVideo, setSelectedVideo] = useState<PreviewVideo | null>(null);
  const [currentAnalysis, setCurrentAnalysis] = useState<VideoAnalysis | null>(null);
  const [quiz, setQuiz] = useState<QuizQuestion[]>([]);
  const [quizLoading, setQuizLoading] = useState(false);
  const [flashcards, setFlashcards] = useState<Flashcard[]>([]);
  const [flashcardsLoading, setFlashcardsLoading] = useState(false);
  const [history, setHistory] = useState<VideoAnalysis[]>(() => getCachedHistory() || []);
  const [historyLoading, setHistoryLoading] = useState(() => !getCachedHistory());
  const [user, setUser] = useState<any>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [tutorialOpen, setTutorialOpen] = useState(false);
  const navigate = useNavigate();
  const logo = useAppLogo();
  const videoRef = useRef<YouTubeEmbedHandle>(null);
  const analysisRequestRef = useRef(0);
  const quizGeneratingRef = useRef<string | null>(null);
  const flashcardsGeneratingRef = useRef<string | null>(null);
  const quizGeneratedRef = useRef<string | null>(null);
  const flashcardsGeneratedRef = useRef<string | null>(null);
  const [videoTime, setVideoTime] = useState(0);

  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange(async (event, session) => {
      if (event === "SIGNED_OUT") {
        navigate("/auth");
        return;
      }
      if (event === "SIGNED_IN" && session?.user) {
        setUser(session.user);
        try {
          await supabase.from("login_logs").insert({
            user_id: session.user.id,
            email: session.user.email || "",
            full_name: session.user.user_metadata?.full_name || "",
            user_agent: navigator.userAgent,
          });
        } catch (e) { console.error("Login log error:", e); }
        try {
        await supabase.rpc("add_xp", { _user_id: session.user.id, _amount: 5 });
      } catch (e) { /* ignore */ }
      }
      setUser(session?.user || null);
    });

    supabase.auth.getSession().then(({ data: { session } }) => {
      if (!session) {
        navigate("/auth");
        return;
      }
      setUser(session.user);
      // Show tutorial for new users (once)
      if (shouldShowTutorial()) setTimeout(() => setTutorialOpen(true), 600);
    });

    return () => subscription.unsubscribe();
  }, [navigate]);

  useEffect(() => {
    if (user) {
      loadHistory();
      checkAdmin();
    }
  }, [user]);

  const checkAdmin = async () => {
    const { data } = await supabase
      .from("user_roles")
      .select("role")
      .eq("user_id", user.id)
      .eq("role", "admin");
    setIsAdmin((data?.length || 0) > 0);
  };

  const loadHistory = async () => {
    try {
      const data = await fetchHistory();
      setHistory(data);
    } catch (e) {
      console.error("Failed to load history:", e);
    } finally {
      setHistoryLoading(false);
    }
  };

  const handlePreviewVideo = useCallback((video: PreviewVideo) => {
    if (!extractVideoId(video.url)) {
      toast.error("Enter a valid YouTube video link.");
      return;
    }
    analysisRequestRef.current += 1;
    quizGeneratingRef.current = null;
    flashcardsGeneratingRef.current = null;
    quizGeneratedRef.current = null;
    flashcardsGeneratedRef.current = null;
    setIsLoading(false);
    setCurrentAnalysis(null);
    setSelectedVideo(video);
    setLensOpen(false);
    setOverlayMode(false);
    setQuiz([]);
    setFlashcards([]);
    setQuizLoading(false);
    setFlashcardsLoading(false);
    setVideoTime(0);
  }, []);

  const handlePreviewUrl = useCallback((url: string) => {
    handlePreviewVideo({ url, title: "YouTube video" });
  }, [handlePreviewVideo]);

  const handleAnalyze = async (url: string) => {
    const requestId = ++analysisRequestRef.current;
    setIsLoading(true);
    try {
      const analysis = await analyzeVideo(url);
      if (requestId !== analysisRequestRef.current) return;
      setCurrentAnalysis(analysis);
      setSelectedVideo(null);
      setLensOpen(true);
      setOverlayMode(true);
      setQuiz([]);
      setFlashcards([]);
      quizGeneratedRef.current = null;
      flashcardsGeneratedRef.current = null;
      toast.success("Video analyzed successfully!");
      loadHistory();

      try {
        await supabase.rpc("add_xp", { _user_id: user.id, _amount: 25 });
      } catch (e) { /* ignore */ }

    } catch (e) {
      if (requestId === analysisRequestRef.current) {
        toast.error(e instanceof Error ? e.message : "Failed to analyze video.");
      }
    } finally {
      if (requestId === analysisRequestRef.current) setIsLoading(false);
    }
  };

  const handleSelectHistory = useCallback((analysis: VideoAnalysis) => {
    analysisRequestRef.current += 1;
    quizGeneratingRef.current = null;
    flashcardsGeneratingRef.current = null;
    quizGeneratedRef.current = analysis.quiz?.length ? analysis.id : null;
    flashcardsGeneratedRef.current = null;
    setIsLoading(false);
    setSelectedVideo(null);
    setCurrentAnalysis(analysis);
    setLensOpen(true);
    setOverlayMode(true);
    setQuiz(analysis.quiz || []);
    setFlashcards([]);
    setQuizLoading(false);
    setFlashcardsLoading(false);
  }, []);

  const handleGenerateQuiz = useCallback(async () => {
    const analysis = currentAnalysis;
    if (!analysis?.transcript.length || quiz.length || quizGeneratingRef.current === analysis.id || quizGeneratedRef.current === analysis.id) return;
    const requestId = analysisRequestRef.current;
    quizGeneratingRef.current = analysis.id;
    setQuizLoading(true);
    try {
      const questions = await generateQuiz(analysis.transcript);
      if (requestId !== analysisRequestRef.current) return;
      setQuiz(questions);
      if (questions.length) quizGeneratedRef.current = analysis.id;
      else toast.info("No quiz questions were available for this lecture.");
    } catch (e) {
      if (requestId === analysisRequestRef.current) {
        toast.error(e instanceof Error ? e.message : "Quiz generation failed.");
      }
    } finally {
      if (quizGeneratingRef.current === analysis.id) quizGeneratingRef.current = null;
      if (requestId === analysisRequestRef.current) setQuizLoading(false);
    }
  }, [currentAnalysis, quiz]);

  const handleGenerateFlashcards = useCallback(async () => {
    const analysis = currentAnalysis;
    if (!analysis?.transcript.length || flashcards.length || flashcardsGeneratingRef.current === analysis.id || flashcardsGeneratedRef.current === analysis.id) return;
    const requestId = analysisRequestRef.current;
    flashcardsGeneratingRef.current = analysis.id;
    setFlashcardsLoading(true);
    try {
      const cards = await generateFlashcards(analysis.transcript);
      if (requestId !== analysisRequestRef.current) return;
      setFlashcards(cards);
      if (cards.length) flashcardsGeneratedRef.current = analysis.id;
      else toast.info("No flashcards were available for this lecture.");
    } catch (e) {
      if (requestId === analysisRequestRef.current) {
        toast.error(e instanceof Error ? e.message : "Flashcard generation failed.");
      }
    } finally {
      if (flashcardsGeneratingRef.current === analysis.id) flashcardsGeneratingRef.current = null;
      if (requestId === analysisRequestRef.current) setFlashcardsLoading(false);
    }
  }, [currentAnalysis, flashcards]);

  const handleQuizComplete = async (score: number, total: number) => {
    if (currentAnalysis?.id) {
      try {
        await updateQuizScore(currentAnalysis.id, score, total);
        loadHistory();
        const xpEarned = Math.round((score / total) * 50);
        await supabase.rpc("add_xp", { _user_id: user.id, _amount: xpEarned });
        toast.success(`+${xpEarned} XP earned!`);
      } catch (e) { console.error(e); }
    }
  };

  const handleSignOut = async () => {
    await supabase.auth.signOut();
  };

  if (!user) return null;

  return (
    <div className="relative min-h-screen min-h-[100dvh] gradient-surface overflow-x-hidden">
      {/* Ambient glow field */}
      <div className="pointer-events-none fixed inset-0 overflow-hidden -z-10">
        <div className="absolute -top-40 -left-32 h-[26rem] w-[26rem] rounded-full bg-accent/20 blur-[120px] animate-glow-pulse" />
        <div className="absolute -bottom-40 -right-32 h-[26rem] w-[26rem] rounded-full bg-primary/10 blur-[120px]" />
      </div>
      <AdPopup />

      {/* Header */}
      <header className="border-b border-foreground/10 glass sticky top-0 z-40 safe-top animate-fade-in">
        <div className="max-w-7xl mx-auto px-3 sm:px-6 py-2.5 sm:py-3 flex items-center justify-between">
          <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
            <img src={logo} alt="Edspire Lens" className="h-7 w-7 sm:h-10 sm:w-10 object-contain shrink-0" />
            <h1 className="font-display text-base sm:text-xl font-bold text-foreground truncate uppercase tracking-tighter">
              Edspire <span className="text-gradient">Lens</span>
            </h1>
          </div>
          <div className="flex items-center gap-0.5 sm:gap-2 shrink-0">
            <InstallButton />
            {currentAnalysis && !lensOpen && (
              <button
                onClick={() => setLensOpen(true)}
                className="text-[10px] sm:text-xs px-2 sm:px-3 py-1 sm:py-1.5 rounded-full gradient-accent text-accent-foreground font-medium shadow-sm hover:opacity-90 transition-opacity animate-scale-in"
              >
                Open Lens
              </button>
            )}
            {isAdmin && (
              <Button variant="ghost" size="icon" onClick={() => navigate("/admin")} className="h-8 w-8 sm:h-9 sm:w-9 text-muted-foreground hover:text-accent" title="Admin Panel">
                <Shield className="h-4 w-4" />
              </Button>
            )}
            <Button variant="ghost" size="icon" onClick={() => navigate("/schedule")} className="h-8 w-8 sm:h-9 sm:w-9 text-muted-foreground hover:text-accent" title="Study Schedule">
              <CalendarDays className="h-4 w-4" />
            </Button>
            <Button variant="ghost" size="icon" onClick={() => navigate("/analytics")} className="h-8 w-8 sm:h-9 sm:w-9 text-muted-foreground hover:text-accent" title="Performance">
              <TrendingUp className="h-4 w-4" />
            </Button>
            <button onClick={() => navigate("/profile")} className="hover:opacity-80 transition-opacity" title="Profile">
              <MiniMascot />
            </button>
            <ThemeToggle />
            <Button variant="ghost" size="sm" onClick={handleSignOut} className="gap-1 sm:gap-1.5 text-muted-foreground hover:text-foreground h-8 sm:h-9 px-2 sm:px-3">
              <LogOut className="h-4 w-4" />
              <span className="hidden sm:inline text-xs">Sign out</span>
            </Button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="max-w-6xl mx-auto px-3 sm:px-6 py-6 sm:py-12 space-y-6 sm:space-y-10">
        <DueTodayDeck />
        {/* Hero */}
        {!overlayMode && (
          <div className="text-center space-y-3 sm:space-y-5 max-w-3xl mx-auto pt-1 sm:pt-4 animate-fade-in">
            <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full border border-accent/30 bg-accent/10 animate-scale-in">
              <Sparkles className="h-3 w-3 text-accent" />
              <span className="hud-label">AI Study Companion</span>
            </div>
            <h2 className="font-display text-[1.7rem] leading-[1.12] sm:text-5xl font-bold text-foreground">
              Find a lecture. Choose{" "}
              <span className="text-gradient">when AI starts.</span>
            </h2>
            <p className="text-sm sm:text-base text-muted-foreground leading-relaxed max-w-xl mx-auto px-2 sm:px-0">
              Search YouTube or paste a link to preview first. Generate the study kit only when you’re ready.
            </p>
          </div>
        )}

        <VideoInput onPreview={handlePreviewUrl} />

        {selectedVideo && !overlayMode && (
          <section className="max-w-4xl mx-auto w-full space-y-3 rounded-xl border border-accent/20 bg-card/70 p-3 sm:p-5 shadow-card animate-fade-in">
            <div className="flex items-start gap-3">
              {selectedVideo.thumbnail && (
                <img src={selectedVideo.thumbnail} alt="" className="hidden sm:block h-14 w-24 rounded-md object-cover shrink-0" />
              )}
              <div className="min-w-0 flex-1">
                <p className="hud-label text-accent">Ready to study · preview uses no AI</p>
                <h3 className="mt-1 text-sm sm:text-base font-semibold text-foreground line-clamp-2">{selectedVideo.title}</h3>
                {selectedVideo.channel && <p className="mt-1 text-xs text-muted-foreground truncate">{selectedVideo.channel}</p>}
              </div>
              <Button variant="ghost" size="icon" onClick={() => setSelectedVideo(null)} aria-label="Clear selected video" title="Clear selected video" className="shrink-0">
                <X className="h-4 w-4" />
              </Button>
            </div>
            <YouTubeEmbed ref={videoRef} videoUrl={selectedVideo.url} videoTitle={selectedVideo.title} onTimeUpdate={setVideoTime} />
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-t border-foreground/10 pt-3">
              <p className="text-xs leading-relaxed text-muted-foreground">Generation checks the shared video cache first. Quizzes and flashcards are created only when you open them.</p>
              <Button onClick={() => handleAnalyze(selectedVideo.url)} disabled={isLoading} className="shrink-0 gap-2 gradient-accent text-accent-foreground">
                {isLoading ? <><Loader2 className="h-4 w-4 animate-spin" />Generating study kit…</> : <><Sparkles className="h-4 w-4" />Generate AI Study Kit</>}
              </Button>
            </div>
          </section>
        )}

        <AdBanner placement="home" />

        {overlayMode && currentAnalysis ? (
          <div className="space-y-4">
            <YouTubeEmbed ref={videoRef} videoUrl={currentAnalysis.video_url} videoTitle={currentAnalysis.video_title} onTimeUpdate={setVideoTime} />
            <AudioPlayer videoUrl={currentAnalysis.video_url} />
          </div>
        ) : null}

        {/* Bento grid */}
        <div className="grid grid-cols-12 gap-4 sm:gap-6">
          {!overlayMode && (
            <>
              <section className="col-span-12 lg:col-span-8 bento p-4 sm:p-5 relative overflow-hidden">
                <div className="absolute inset-0 grid-noise pointer-events-none" />
                <div className="relative"><SimulatedOverlay /></div>
              </section>

              <section className="col-span-12 lg:col-span-4 bento p-4 sm:p-5 relative overflow-hidden flex flex-col">
                <div className="absolute inset-0 grid-noise pointer-events-none" />
                <div className="relative flex-1 flex flex-col">
                  <h3 className="hud-label mb-3">Discover Lectures</h3>
                  <YouTubeSearch onSelect={handlePreviewVideo} />
                  <div className="mt-auto pt-5">
                    <div className="rounded-2xl border border-accent/20 bg-gradient-to-br from-accent/15 to-transparent p-4">
                      <p className="font-mono-hud text-[10px] uppercase tracking-widest text-accent mb-1">Pro Tip</p>
                      <p className="text-[11px] leading-relaxed text-muted-foreground">
                        Install Edspire Lens to your home screen and keep the AI tutor one tap away while you study.
                      </p>
                    </div>
                  </div>
                </div>
              </section>
            </>
          )}

          <section className="col-span-12 bento p-4 sm:p-5 relative overflow-hidden">
            <div className="absolute inset-0 grid-noise pointer-events-none" />
            <div className="relative">
              {historyLoading ? (
                <div className="w-full">
                  <Skeleton className="h-4 w-40 mb-4" />
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                    {[0, 1, 2].map((i) => (
                      <div key={i} className="p-5 rounded-2xl border border-foreground/10 space-y-3">
                        <Skeleton className="h-4 w-full" />
                        <Skeleton className="h-4 w-2/3" />
                        <Skeleton className="h-3 w-1/2" />
                        <Skeleton className="h-2 w-full rounded-full" />
                      </div>
                    ))}
                  </div>
                </div>
              ) : history.length > 0 ? (
                <HistorySection history={history} onSelect={handleSelectHistory} />
              ) : (
                <div className="text-center py-6">
                  <p className="hud-label mb-2">Memory Index Empty</p>
                  <p className="text-xs text-muted-foreground">Analyze your first lecture to start building mastery.</p>
                </div>
              )}
            </div>
          </section>
        </div>

        <AdBanner placement="between_content" />
      </main>

      {currentAnalysis && (
        <Suspense fallback={<div className="fixed inset-0 z-50 flex items-center justify-center bg-background/50"><Loader2 className="h-6 w-6 animate-spin text-accent" /></div>}>
          <FloatingLens
            isOpen={lensOpen}
            onClose={() => setLensOpen(false)}
            summary={currentAnalysis.summary}
            notes={currentAnalysis.notes}
            transcript={currentAnalysis.transcript}
            quiz={quiz}
            quizLoading={quizLoading}
            flashcards={flashcards}
            flashcardsLoading={flashcardsLoading}
            videoTitle={currentAnalysis.video_title}
            analysisId={currentAnalysis.id}
            onQuizComplete={handleQuizComplete}
            onSeekVideo={(sec) => videoRef.current?.seekTo(sec)}
            onGenerateQuiz={handleGenerateQuiz}
            onGenerateFlashcards={handleGenerateFlashcards}
          />
        </Suspense>
      )}

      {currentAnalysis && overlayMode && quiz.length > 0 && (
        <AIQuizCompanion
          quiz={quiz}
          transcript={currentAnalysis.transcript}
          getCurrentTime={() => videoRef.current?.getCurrentTime() ?? videoTime}
          visible={!lensOpen}
        />
      )}

      <Suspense fallback={null}><AppDrawer /></Suspense>
      <footer className="max-w-7xl mx-auto px-4 py-6 text-center text-xs text-muted-foreground">
        <button onClick={() => navigate("/about")} className="hover:text-accent underline-offset-2 hover:underline">
          About & Legal
        </button>
      </footer>
      {tutorialOpen && (
        <Suspense fallback={null}>
          <TutorialOverlay onClose={() => setTutorialOpen(false)} />
        </Suspense>
      )}
    </div>
  );
};

export default Index;
