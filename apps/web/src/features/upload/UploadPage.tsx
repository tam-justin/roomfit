import { useId, useRef, useState, type DragEvent } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { CircleCheck, Film, Footprints, LoaderCircle, Smartphone, Sun, Upload, Video } from "lucide-react";
import { Button } from "../../components/ui/button";
import { Card } from "../../components/ui/card";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { cn } from "../../lib/utils";
import { newKey } from "../../data/api";
import { explainUploadError, readVideoDuration, uploadRoom, VIDEO_LIMITS, type UploadProblem, type UploadStage } from "../../data/upload";
import { HumanCheck } from "./HumanCheck";

type FileState = { file: File; seconds: number | null; error: string | null } | null;

function describeSize(bytes: number) {
  return bytes >= 1024 ** 3 ? `${(Math.ceil((bytes / 1024 ** 3) * 10) / 10).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
}

async function checkVideo(file: File): Promise<FileState> {
  if (!file.type.startsWith("video/")) return { file, seconds: null, error: "That file isn't a video. Choose the clip you filmed on your phone." };
  if (file.size > VIDEO_LIMITS.maxBytes) return { file, seconds: null, error: `This video is ${describeSize(file.size)}. Videos can be up to 1.5 GB. Record in 4K at 30 fps or lower.` };
  const seconds = await readVideoDuration(file);
  if (seconds === null) return { file, seconds, error: "This video can't be read in the browser. Try exporting it again as MP4 or MOV." };
  if (seconds < VIDEO_LIMITS.minSeconds) return { file, seconds, error: `This video is ${Math.round(seconds)} seconds. Film for at least 30 seconds so every wall is seen.` };
  if (seconds > VIDEO_LIMITS.maxSeconds) return { file, seconds, error: `This video is ${Math.round(seconds)} seconds. Keep it under 2 minutes.` };
  return { file, seconds, error: null };
}

const STAGE_TEXT: Record<UploadStage, string> = {
  reserving: "Getting the upload ready",
  uploading: "Uploading video",
  starting: "Starting the scan",
};

export function UploadPage() {
  const nameId = useId();
  const fileId = useId();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const inputRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [video, setVideo] = useState<FileState>(null);
  const [checking, setChecking] = useState(false);
  const [over, setOver] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [resetCheck, setResetCheck] = useState(0);
  const [stage, setStage] = useState<UploadStage | null>(null);
  const [progress, setProgress] = useState(0);
  const [problem, setProblem] = useState<UploadProblem | null>(null);
  // One key per upload, kept across retries so a retry reuses the same room instead of making another.
  const key = useRef<string | null>(null);

  const pick = async (file: File | undefined) => {
    if (!file) return;
    setChecking(true);
    setProblem(null);
    key.current = null;
    setVideo(await checkVideo(file));
    setChecking(false);
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    void pick(e.dataTransfer.files[0]);
  };

  const busy = stage !== null;
  // A retry of an upload that already has a room doesn't need a new human check.
  const needsCheck = key.current === null;
  const ready = name.trim().length > 0 && video && !video.error && (token || !needsCheck) && !busy;

  const submit = async () => {
    if (!ready || !video) return;
    key.current ??= newKey();
    setProblem(null);
    setProgress(0);
    let reached: UploadStage = "reserving";
    try {
      const id = await uploadRoom(
        { name: name.trim(), file: video.file, turnstileToken: token, key: key.current },
        (s) => {
          reached = s;
          setStage(s);
        },
        setProgress,
      );
      void qc.invalidateQueries({ queryKey: ["rooms"] });
      navigate(`/rooms/${id}`);
    } catch (e) {
      const p = explainUploadError(e);
      setStage(null);
      setProblem(p);
      // Turnstile tokens are single-use: any failure before the room exists needs a fresh check.
      if (p.freshKey || reached === "reserving") key.current = null;
      if (p.resetCheck || reached === "reserving") setResetCheck((n) => n + 1);
      if (p.freshKey) void qc.invalidateQueries({ queryKey: ["rooms"] });
    }
  };

  return (
    <div className="grid gap-8">
      <div className="grid gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">Scan a room</h1>
        <p className="text-base text-muted-foreground">Upload a 30-second to 2-minute video. The scan takes about 8 minutes.</p>
      </div>

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <Card className="grid gap-6 p-5 sm:p-6">
          <div className="grid gap-1.5">
            <Label htmlFor={nameId}>Room name</Label>
            <Input
              id={nameId}
              value={name}
              maxLength={80}
              placeholder="Dorm room, Bedroom…"
              disabled={busy}
              onChange={(e) => {
                setName(e.target.value);
                key.current = null;
              }}
              className="max-w-sm"
            />
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor={fileId}>Video</Label>
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setOver(true);
              }}
              onDragLeave={() => setOver(false)}
              onDrop={onDrop}
              className={cn(
                "grid justify-items-center gap-3 rounded-lg border-2 border-dashed border-border px-6 py-10 text-center transition-colors",
                over && "border-primary bg-primary-soft",
              )}
            >
              {video && !video.error ? (
                <>
                  <CircleCheck className="size-7 text-primary" aria-hidden />
                  <div className="grid gap-0.5">
                    <p className="font-medium break-all">{video.file.name}</p>
                    <p className="text-sm text-muted-foreground tabular">
                      {describeSize(video.file.size)}
                      {video.seconds !== null && `, ${Math.floor(video.seconds / 60)}:${String(Math.round(video.seconds % 60)).padStart(2, "0")}`}
                    </p>
                  </div>
                </>
              ) : (
                <>
                  <span className="grid size-11 place-items-center rounded-full bg-surface-2">
                    {checking ? <LoaderCircle className="size-5 animate-spin" aria-hidden /> : <Video className="size-5" aria-hidden />}
                  </span>
                  <p className="text-base">
                    <span className="font-medium">Drop your video here</span>
                    <span className="text-muted-foreground"> or choose a file. MOV or MP4, 30 seconds to 2 minutes, up to 1.5 GB.</span>
                  </p>
                </>
              )}
              <input
                ref={inputRef}
                id={fileId}
                type="file"
                accept="video/*"
                className="sr-only"
                onChange={(e) => void pick(e.target.files?.[0])}
                aria-describedby={video?.error ? `${fileId}-err` : undefined}
              />
              <Button size="sm" onClick={() => inputRef.current?.click()} disabled={busy}>
                <Upload />
                {video ? "Choose a different video" : "Choose video"}
              </Button>
            </div>
            {video?.error && (
              <p id={`${fileId}-err`} role="alert" className="text-sm text-danger">
                {video.error}
              </p>
            )}
          </div>

          <div className="grid gap-1.5">
            <span className="text-sm font-medium">Confirm you're a person</span>
            <HumanCheck onToken={setToken} resetKey={resetCheck} />
          </div>

          {problem && (
            <div className="grid gap-1 rounded-md bg-danger-soft p-3" role="alert">
              <p className="font-semibold text-danger">{problem.title}</p>
              <p className="text-base">{problem.message}</p>
            </div>
          )}

          {stage !== null ? (
            <div className="grid gap-2" role="status" aria-label="Upload progress">
              <div className="flex justify-between text-sm">
                <span className="flex items-center gap-2">
                  <LoaderCircle className="size-3.5 animate-spin" aria-hidden />
                  {STAGE_TEXT[stage]}
                </span>
                {stage === "uploading" && <span className="tabular text-muted-foreground">{Math.round(progress * 100)}%</span>}
              </div>
              <div
                className="h-1.5 overflow-hidden rounded-full bg-surface-2"
                role="progressbar"
                aria-label="Video upload"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(progress * 100)}
              >
                <div className="h-full bg-primary transition-[width]" style={{ width: `${(stage === "reserving" ? 0 : progress) * 100}%` }} />
              </div>
            </div>
          ) : (
            <Button variant="primary" size="lg" className="justify-self-start" disabled={!ready} onClick={() => void submit()}>
              {problem?.retryable && key.current ? "Try again" : "Upload and scan"}
            </Button>
          )}
        </Card>

        <aside aria-labelledby="film-tips" className="grid gap-4 rounded-lg bg-surface-2 p-5">
          <h2 id="film-tips" className="text-base font-semibold">
            Filming tips
          </h2>
          <ul className="grid gap-4 text-sm">
            <Tip icon={Footprints} title="Walk the edge slowly">
              Start at the door and walk once around the room, pointing the camera at the walls.
            </Tip>
            <Tip icon={Smartphone} title="Hold the phone at chest height">
              Keep it upright and steady. Include each corner and the floor along the walls.
            </Tip>
            <Tip icon={Sun} title="Turn the lights on">
              Open the blinds too. Dark corners make walls harder to measure.
            </Tip>
            <Tip icon={Film} title="Record in 4K at 30 fps or lower">
              Higher settings don't improve the scan and make the upload slower. Two minutes of 4K at 30 fps is about
              350–700 MB; videos can be up to 1.5 GB.
            </Tip>
          </ul>
        </aside>
      </div>
    </div>
  );
}

function Tip({ icon: Icon, title, children }: { icon: typeof Sun; title: string; children: React.ReactNode }) {
  return (
    <li className="flex gap-3">
      <Icon className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
      <div className="grid gap-0.5">
        <p className="font-medium">{title}</p>
        <p className="text-muted-foreground">{children}</p>
      </div>
    </li>
  );
}
