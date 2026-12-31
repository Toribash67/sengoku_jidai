import type {
  Command,
  LegalCardPlay,
  LegalMove,
  LegalPlacement,
  LegalPlan,
  LegalStrike,
  OperationCard,
  PendingChoice,
  PlayerGameEvent,
  PlayerGameView,
  SeatId
} from "@sengoku-jidai/engine/client";
import {
  type ArmedOrder,
  type StrikeType,
  armMove,
  armStrike,
  candidateTiles,
  decisionTileChoices,
  pickedDecisionChoice,
  resolveArmedTile,
  verbAvailability
} from "./components/board/orders.js";
import { getMap } from "@sengoku-jidai/engine/client";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import type { AiThinkTime, ChatMessage } from "@sengoku-jidai/shared";
import { ActionBar } from "./components/board/ActionBar.js";
import { AreaDetails } from "./components/board/AreaDetails.js";
import { CardPreview } from "./components/board/CardPreview.js";
import { cardLabel } from "./components/board/cardImages.js";
import { CombatPanel } from "./components/board/CombatPanel.js";
import { PendingDecisionPanel } from "./components/board/PendingDecisionPanel.js";
import { Hand } from "./components/board/Hand.js";
import { describeArea } from "./components/board/areaLabel.js";
import type { EventLookup } from "./components/board/eventLog.js";
import { GameLog } from "./components/board/GameLog.js";
import { buildLogEntries, mergeChat, type LoggedEvent } from "./components/board/logEntries.js";
import { capitalizeSeat, seatDisplayName } from "./components/board/gameOver.js";
import { CommanderPips } from "./components/CommanderPips.js";
import { GameOverOverlay } from "./components/GameOverOverlay.js";
import {
  type ComposerState,
  VERB,
  largestPlacementPerType,
  stagedCountsFor,
  sumCounts
} from "./components/board/composer.js";
import { MapBoard } from "./components/board/MapBoard.js";
import { useTerrainPicker } from "./components/board/useTerrainPicker.js";
import { TerrainPicker } from "./components/board/TerrainPicker.js";
import { ensureMapLoaded } from "./client/maps.js";
import type { GameSeatInfo, SeatToken } from "@sengoku-jidai/shared";
import {
  apiErrorMessage,
  claimSeat,
  createGame,
  fetchChat,
  fetchEvents,
  fetchGameView,
  fetchSpectatorChat,
  fetchSpectatorEvents,
  fetchSpectators,
  fetchSpectatorView,
  postChat,
  spectatorClientId,
  submitCommand
} from "./client/api.js";
import { forgetGame, loadSeatTokens, rememberSeatTokens } from "./state/localGame.js";
import { chatEnabled } from "./state/chat.js";
import { useChatAlert } from "./state/chatAlert.js";
import { MIN_MAP_WIDTH, MIN_PANEL_WIDTH, usePanelFit } from "./state/panelFit.js";
import { onClockSeat } from "./state/onClock.js";
import { gameUrl, inviteUrl, navigateTo, spectateUrl, useRoute } from "./state/route.js";
import { shouldPoll } from "./state/polling.js";
import { useTurnAlert } from "./state/turnAlert.js";
import { affectedTileIds } from "./components/board/eventTiles.js";
import { CreateGameScreen } from "./components/CreateGameScreen.js";
import { ClaimSeatPrompt } from "./components/ClaimSeatPrompt.js";
import { EditorScreen } from "./components/editor/EditorScreen.js";
import { MapLibraryScreen } from "./components/MapLibraryScreen.js";
import { AdminScreen } from "./components/AdminScreen.js";
import { PlayersPanel } from "./components/PlayersPanel.js";

/** How long the opponent's changed tiles pulse before the highlight clears. */
const FLASH_MS = 1500;

/** How often a seat refreshes the live spectator count while the game is active. */
const SPECTATOR_POLL_MS = 15_000;

interface LoadedGame {
  gameId: string;
  /** The seat token, or the spectator token when `spectating`. */
  token: string;
  heldSeats: SeatToken[];
  revision: number;
  view: PlayerGameView;
  seatInfo: GameSeatInfo[];
  /** A read-only spectator view loaded from a /g/:id/watch link. */
  spectating: boolean;
  /** This tab's spectator id (spectators only), so the server counts distinct watchers. */
  spectatorClientId?: string;
}

/** The latest spectator count + shareable link a seat holds, keyed by game. */
interface SpectatorInfo {
  gameId: string;
  count: number;
  link: string;
}

/** Fetch the current view through the seat or spectator API, as the loaded game requires. */
function fetchViewFor(game: LoadedGame) {
  return game.spectating
    ? fetchSpectatorView(game.gameId, game.token, game.spectatorClientId ?? "")
    : fetchGameView(game.gameId, game.token);
}

function eventsFetcher(spectating: boolean) {
  return spectating ? fetchSpectatorEvents : fetchEvents;
}

function chatFetcher(spectating: boolean) {
  return spectating ? fetchSpectatorChat : fetchChat;
}

export function App() {
  const [game, setGame] = useState<LoadedGame | null>(null);
  const terrain = useTerrainPicker(game?.view.mapId ?? "");
  const [selectedAreaId, setSelectedAreaId] = useState<string | null>(null);
  const [composer, setComposer] = useState<ComposerState | null>(null);
  // The source the stepper adjusts (the last-clicked glowing tile during a move).
  const [activeSourceId, setActiveSourceId] = useState<string | null>(null);
  // The hand card shown in the large preview overlay, if any.
  const [previewCard, setPreviewCard] = useState<OperationCard | null>(null);
  // A move/strike order being targeted: the player armed a verb (or played a move/strike card)
  // and now picks a candidate tile on the map. Placement/Plan open their composer directly.
  const [armedOrder, setArmedOrder] = useState<ArmedOrder | null>(null);
  // The seat's event history, oldest first, each tagged with its revision (to interleave chat).
  const [events, setEvents] = useState<LoggedEvent[]>([]);
  // Chat lines, oldest first; null until the history has loaded (so the unread alert has a
  // baseline and does not fire for old messages).
  const [chat, setChat] = useState<ChatMessage[] | null>(null);
  // Tiles the opponent changed on their last turn, pulsed briefly on the board then cleared.
  const [flashAreaIds, setFlashAreaIds] = useState<ReadonlySet<string>>(() => new Set());
  const flashTimerRef = useRef<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The gameId whose game-over overlay has been dismissed (to view the final board). Keyed by
  // gameId so it auto-resets for a different game and survives the 3s poll replacing the view.
  const [dismissedEndFor, setDismissedEndFor] = useState<string | null>(null);
  const layoutRef = useRef<HTMLElement>(null);
  const draggingRef = useRef(false);
  const route = useRoute();
  const loadedKeyRef = useRef<string | null>(null);
  // Re-fit when the game/map changes, and when the terrain picker appears above the map (its
  // options load asynchronously and it adds height to the board column).
  const panelFit = usePanelFit(
    layoutRef,
    game ? `${game.gameId}:${game.view.mapId}:${terrain.options.length > 1}` : ""
  );

  // Forget the active source whenever the composed order changes or clears.
  useEffect(() => {
    setActiveSourceId(null);
  }, [composer?.spaceId]);

  function handleDividerPointerDown(event: PointerEvent<HTMLDivElement>) {
    draggingRef.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function handleDividerPointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!draggingRef.current || !layoutRef.current) {
      return;
    }
    const rect = layoutRef.current.getBoundingClientRect();
    const max = Math.max(MIN_PANEL_WIDTH, rect.width - MIN_MAP_WIDTH);
    const next = Math.min(Math.max(rect.right - event.clientX, MIN_PANEL_WIDTH), max);
    panelFit.dragTo(next);
  }

  function handleDividerPointerUp(event: PointerEvent<HTMLDivElement>) {
    if (draggingRef.current) {
      panelFit.commit();
    }
    draggingRef.current = false;
    event.currentTarget.releasePointerCapture(event.pointerId);
  }

  // Load the seat named by the current /g/:id#token route (or the spectator view for a
  // /g/:id/watch#token route). Keyed on the route only, so a "view as" switch (which changes
  // game.token but not the URL) does not trigger a reload.
  useEffect(() => {
    if (route.kind !== "game" && route.kind !== "spectate") {
      loadedKeyRef.current = null;
      setGame(null);
      return;
    }
    const { gameId, token } = route;
    const spectating = route.kind === "spectate";
    const key = spectating ? `watch:${gameId}#${token}` : `${gameId}#${token}`;
    if (loadedKeyRef.current === key) {
      return;
    }
    loadedKeyRef.current = key;

    if (!token) {
      setError(
        spectating
          ? "This spectator link is missing its token."
          : "This game link is missing its seat token."
      );
      return;
    }

    let cancelled = false;
    setBusy(true);
    setError(null);
    const clientId = spectating ? spectatorClientId() : undefined;
    // A spectator envelope names no seat (it holds none).
    const load = spectating
      ? fetchSpectatorView(gameId, token, clientId!).then((envelope) => ({
          envelope,
          seat: null
        }))
      : fetchGameView(gameId, token).then((envelope) => ({ envelope, seat: envelope.seat }));
    void load
      .then(async ({ envelope, seat }) => {
        if (cancelled) {
          return;
        }
        await ensureMapLoaded(envelope.view.mapId);
        if (cancelled) {
          return;
        }
        // A spectator holds no seat: never remember its token as one.
        if (seat) {
          rememberSeatTokens(gameId, [{ seat, token }]);
        }
        setGame({
          gameId,
          token,
          heldSeats: spectating ? [] : loadSeatTokens(gameId),
          revision: envelope.revision,
          view: envelope.view,
          seatInfo: envelope.seatInfo,
          spectating,
          ...(clientId ? { spectatorClientId: clientId } : {})
        });
        setSelectedAreaId(null);
        setComposer(null);
        setArmedOrder(null);
        setChat(null);
        const [history, chatHistory] = await Promise.all([
          loadHistory(gameId, token, spectating),
          loadChat(gameId, token, spectating)
        ]);
        if (cancelled) {
          return;
        }
        setEvents(history);
        setChat(chatHistory);
      })
      .catch((caught) => {
        if (!cancelled) {
          setError(apiErrorMessage(caught));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setBusy(false);
        }
      });
    return () => {
      cancelled = true;
      // Release the key if this load was torn down before it finished (e.g. React
      // StrictMode's mount→unmount→remount in dev), so the remount re-fetches instead
      // of seeing the key already claimed and skipping the load.
      if (loadedKeyRef.current === key) {
        loadedKeyRef.current = null;
      }
    };
  }, [route]);

  const gameRef = useRef<LoadedGame | null>(null);
  useEffect(() => {
    gameRef.current = game;
  }, [game]);

  useEffect(() => {
    if (!game || busy) {
      return;
    }
    if (!shouldPoll(game.view, game.seatInfo)) {
      return;
    }
    const interval = window.setInterval(() => {
      const current = gameRef.current;
      if (!current) {
        return;
      }
      void fetchViewFor(current)
        .then(async (envelope) => {
          if (gameRef.current?.token !== current.token) {
            return; // seat switched mid-poll; drop this result
          }
          let newEvents: PlayerGameEvent[] = [];
          let newRevisions: number[] = [];
          if (envelope.revision > current.revision) {
            const fetched = await eventsFetcher(current.spectating)(
              current.gameId,
              current.token,
              current.revision
            );
            newEvents = fetched.events;
            newRevisions = fetched.revisions;
          }
          // Drop a stale tick whose revision is older than what we already hold (overlapping
          // out-of-order polls); >= still lets an unchanged-revision seatInfo update through
          // (e.g. the opponent claiming a seat does not advance the game revision).
          setGame((prev) =>
            prev && prev.token === current.token && envelope.revision >= prev.revision
              ? {
                  ...prev,
                  revision: envelope.revision,
                  view: envelope.view,
                  seatInfo: envelope.seatInfo
                }
              : prev
          );
          if (newEvents.length > 0) {
            // Pulse the tiles the opponent just changed.
            const touched = affectedTileIds(newEvents);
            if (touched.length > 0) {
              if (flashTimerRef.current !== null) {
                window.clearTimeout(flashTimerRef.current);
              }
              setFlashAreaIds(new Set(touched));
              flashTimerRef.current = window.setTimeout(() => {
                setFlashAreaIds(new Set());
                flashTimerRef.current = null;
              }, FLASH_MS);
            }
            setEvents((previous) => [
              ...previous,
              ...newEvents.map((event, index) => ({
                event,
                revision: newRevisions[index] ?? envelope.revision
              }))
            ]);
          }
        })
        .catch(() => {
          // transient poll failure: ignore and let the next tick retry
        });
    }, 3000);
    return () => window.clearInterval(interval);
  }, [game, busy]);

  // Drop any pending tile pulse when switching games (or leaving one).
  useEffect(() => {
    setFlashAreaIds(new Set());
    if (flashTimerRef.current !== null) {
      window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = null;
    }
  }, [game?.gameId]);

  // Chat can arrive at any moment (your own turn, after the game ends), so it has its own light
  // poll, independent of the game-view poll, whenever chat is on and its history has loaded.
  const chatOn = game != null && chatEnabled(game.seatInfo, game.view.viewerSeat);
  const chatLoaded = chat !== null;
  const lastChatIdRef = useRef(0);
  useEffect(() => {
    lastChatIdRef.current = chat?.at(-1)?.id ?? 0;
  }, [chat]);
  useEffect(() => {
    if (!game || !chatOn || !chatLoaded) {
      return;
    }
    const { gameId, token, spectating } = game;
    const fetchChatFor = chatFetcher(spectating);
    const interval = window.setInterval(() => {
      void fetchChatFor(gameId, token, lastChatIdRef.current)
        .then(({ messages }) => {
          if (messages.length > 0 && gameRef.current?.token === token) {
            setChat((previous) => (previous ? mergeChat(previous, messages) : previous));
          }
        })
        .catch(() => {
          // transient poll failure: the next tick retries
        });
    }, 3000);
    return () => window.clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the seat, not every view
  }, [game?.gameId, game?.token, game?.spectating, chatOn, chatLoaded]);

  // A seat's live spectator count + shareable spectator link: fetched at once, then refreshed
  // while the game is active. Failures keep the last value.
  const [spectators, setSpectators] = useState<SpectatorInfo | null>(null);
  const seatGameId = game && !game.spectating ? game.gameId : null;
  const seatToken = game && !game.spectating ? game.token : null;
  const gameActive = game?.view.status === "active";
  useEffect(() => {
    if (!seatGameId || !seatToken) {
      return;
    }
    let cancelled = false;
    const refresh = () => {
      void fetchSpectators(seatGameId, seatToken)
        .then(({ count, spectatorToken }) => {
          if (!cancelled) {
            setSpectators({
              gameId: seatGameId,
              count,
              link: spectateUrl(window.location.origin, seatGameId, spectatorToken)
            });
          }
        })
        .catch(() => {
          // keep the last known count/link; the next tick retries
        });
    };
    refresh();
    const interval = gameActive ? window.setInterval(refresh, SPECTATOR_POLL_MS) : null;
    return () => {
      cancelled = true;
      if (interval !== null) {
        window.clearInterval(interval);
      }
    };
  }, [seatGameId, seatToken, gameActive]);
  const spectatorInfo = spectators && spectators.gameId === seatGameId ? spectators : null;

  const logEntries = useMemo(() => buildLogEntries(events, chat ?? []), [events, chat]);

  // Flash the tab title when the opponent chats while the tab is in the background.
  // A spectator has no opponent: no chat alert.
  const opponentChat = chat?.filter((m) => m.seat !== game?.view.viewerSeat);
  useChatAlert(chat === null || game?.spectating ? null : (opponentChat?.at(-1)?.id ?? 0));

  // Flash the tab title when it becomes the viewer's turn while the tab is backgrounded. Called
  // unconditionally (above the early returns) so the hook order stays stable.
  useTurnAlert(
    game != null &&
      !game.spectating &&
      game.view.status === "active" &&
      game.view.activeSeat === game.view.viewerSeat
  );

  const selectedArea = useMemo(
    () => game?.view.areas.find((area) => area.id === selectedAreaId) ?? null,
    [game?.view.areas, selectedAreaId]
  );

  // INVARIANT: render-time getMap(game.view.mapId) calls (here and below) throw on an
  // unregistered map, so every setGame that introduces a new view must first
  // `await ensureMapLoaded(view.mapId)` — all four new-view sites above do.
  const selectedMapArea = useMemo(
    () => (game && selectedAreaId ? (getMap(game.view.mapId).areas[selectedAreaId] ?? null) : null),
    [game, selectedAreaId]
  );

  // Candidate tiles to glow while a move/strike verb is armed. Nothing glows when idle.
  const legalTargetIds = useMemo(() => {
    if (composer || !armedOrder) {
      return new Set<string>();
    }
    return candidateTiles(armedOrder);
  }, [composer, armedOrder]);
  // Tile choices of a pending decision (a sea to shell again, a battle to resolve next): picked
  // on the map rather than by same-named buttons. A paused combat is answered first.
  const decisionTiles = useMemo(() => {
    const decision = game?.view.pendingDecision;
    if (!game || !decision || game.view.pendingCombat) {
      return [];
    }
    const areas = getMap(game.view.mapId).areas;
    return decisionTileChoices(decision, (id) => areas[id] !== undefined);
  }, [game]);
  const pickedDecision = useMemo(
    () => pickedDecisionChoice(decisionTiles, selectedAreaId),
    [decisionTiles, selectedAreaId]
  );

  // Glowing, clickable tiles for the active composer: move sources, or strike/placement
  // targets. Plan has no tiles. With no composer, a pending decision's tile choices glow.
  const sourceIds = useMemo(() => {
    if (!composer) {
      return new Set(decisionTiles.map((choice) => choice.id));
    }
    if (composer.kind === "move") {
      return new Set(composer.sources.map((s) => s.areaId));
    }
    if (composer.kind === "strike" || composer.kind === "placement") {
      return new Set(composer.targets);
    }
    return new Set<string>();
  }, [composer, decisionTiles]);

  // Staged units per area for the active move/placement, drawn as on-map badges.
  const stagedCounts = useMemo(() => stagedCountsFor(composer), [composer]);

  // Offer only the largest open space per placement type (e.g. Reinforce 6 over 5) to keep
  // the order panel uncluttered; the smaller one reappears once the larger is occupied.
  const placements = useMemo(
    () => largestPlacementPerType(game?.view.legal.placements ?? []),
    [game?.view.legal.placements]
  );

  const availability = useMemo(
    () =>
      game
        ? verbAvailability(game.view.legal)
        : {
            advance: false,
            sail: false,
            bombard: false,
            shell: false,
            siege: false,
            reinforce: false,
            embark: false,
            plan: false,
            pass: false
          },
    [game]
  );

  // Cards in hand that can be played with a deploying commander right now.
  const cardPlays = useMemo(() => game?.view.legal.cardPlays ?? [], [game?.view.legal.cardPlays]);
  const playableCards = useMemo(() => new Set(cardPlays.map((p) => p.card)), [cardPlays]);

  async function handleCreate(
    name: string,
    side: SeatId,
    mapId: string,
    opponent: "human" | "ai",
    aiThinkTime: AiThinkTime
  ) {
    setBusy(true);
    setError(null);
    try {
      const created = await createGame({ name, side, mapId, opponent, aiThinkTime });
      await ensureMapLoaded(created.view.mapId);
      rememberSeatTokens(created.gameId, created.seats);
      const myToken = created.seats.find((s) => s.seat === created.seat)!.token;
      loadedKeyRef.current = `${created.gameId}#${myToken}`;
      setGame({
        gameId: created.gameId,
        token: myToken,
        heldSeats: created.seats,
        revision: created.revision,
        view: created.view,
        seatInfo: created.seatInfo,
        spectating: false
      });
      setSelectedAreaId(null);
      setComposer(null);
      setArmedOrder(null);
      setEvents([]);
      setChat([]);
      navigateTo(gameUrl(created.gameId, myToken));
    } catch (caught) {
      setError(apiErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  // The full per-seat event history, oldest first. The server keeps it from revision 0, so a
  // reload or seat switch restores the whole log instead of starting empty. Resilient: a failed
  // history fetch yields an empty log rather than failing the surrounding view load.
  async function loadHistory(
    gameId: string,
    token: string,
    spectating = false
  ): Promise<LoggedEvent[]> {
    try {
      const { events, revisions } = await eventsFetcher(spectating)(gameId, token, 0);
      return events.map((event, index) => ({ event, revision: revisions[index] ?? 0 }));
    } catch {
      return [];
    }
  }

  // The game's chat so far (same resilience as loadHistory).
  async function loadChat(
    gameId: string,
    token: string,
    spectating = false
  ): Promise<ChatMessage[]> {
    try {
      return (await chatFetcher(spectating)(gameId, token, 0)).messages;
    } catch {
      return [];
    }
  }

  async function handleSendChat(text: string) {
    if (!game) {
      return;
    }
    setError(null);
    try {
      const { message } = await postChat(game.gameId, game.token, text);
      setChat((previous) => mergeChat(previous ?? [], [message]));
    } catch (caught) {
      setError(apiErrorMessage(caught));
      throw caught;
    }
  }

  async function handleClaim(name: string) {
    if (!game) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const envelope = await claimSeat(game.gameId, game.token, name);
      await ensureMapLoaded(envelope.view.mapId);
      setGame({
        ...game,
        revision: envelope.revision,
        view: envelope.view,
        seatInfo: envelope.seatInfo
      });
    } catch (caught) {
      setError(apiErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleSwitchSeat(seat: SeatId) {
    if (!game) {
      return;
    }
    const token = game.heldSeats.find((held) => held.seat === seat)?.token;
    if (!token) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const envelope = await fetchGameView(game.gameId, token);
      await ensureMapLoaded(envelope.view.mapId);
      setGame({
        ...game,
        token,
        revision: envelope.revision,
        view: envelope.view,
        seatInfo: envelope.seatInfo
      });
      setSelectedAreaId(null);
      setComposer(null);
      setArmedOrder(null);
      // The event log is per-seat (each seat's view redacts the opponent's hidden actions), so
      // reload the new seat's own history rather than showing the previous seat's tail.
      setEvents(await loadHistory(game.gameId, token));
      setChat(await loadChat(game.gameId, token));
    } catch (caught) {
      setError(apiErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  function startOrder(move: LegalMove, card?: OperationCard, bonusMax?: number) {
    setComposer({
      kind: "move",
      spaceId: move.spaceId,
      type: move.type,
      targetAreaId: move.targetAreaId,
      sources: move.sources.map((s) => ({ areaId: s.areaId, max: s.max, siegeMax: s.siegeMax })),
      counts: {},
      siegeCounts: {},
      card,
      bonus: bonusMax !== undefined ? 0 : undefined,
      bonusMax
    });
    setArmedOrder(null);
  }

  function startStrike(strike: LegalStrike, card?: OperationCard) {
    setComposer({
      kind: "strike",
      spaceId: strike.spaceId,
      type: strike.type,
      linkedAreaId: strike.linkedAreaId,
      targets: [...strike.targets],
      dice: strike.dice,
      targetAreaId: strike.targets.length === 1 ? strike.targets[0]! : null,
      card
    });
    setArmedOrder(null);
  }

  function startPlacement(placement: LegalPlacement, card?: OperationCard) {
    setComposer({
      kind: "placement",
      spaceId: placement.spaceId,
      type: placement.type,
      unit: placement.unit,
      targets: [...placement.targets],
      pool: placement.pool,
      reserve: placement.reserve,
      counts: {},
      siegeCounts: {},
      siegeMax: placement.siegeMax,
      card
    });
    setArmedOrder(null);
  }

  function startPlan(plan: LegalPlan) {
    setComposer({ kind: "plan", spaceId: plan.spaceId, initiative: plan.initiative });
  }

  // Arm a move/strike verb from the palette: glow its candidate tiles, await a tile click.
  function armVerb(verb: "advance" | "sail" | StrikeType) {
    if (!game) {
      return;
    }
    const armed =
      verb === "advance" || verb === "sail"
        ? armMove(game.view.legal, verb)
        : armStrike(game.view.legal, verb);
    if (armed) {
      setComposer(null);
      setArmedOrder(armed);
    }
  }

  // Open the composer for the order the clicked candidate tile resolves to.
  function resolveArmed(areaId: string) {
    if (!armedOrder) {
      return;
    }
    const resolved = resolveArmedTile(armedOrder, areaId);
    if (!resolved) {
      return;
    }
    if (resolved.kind === "move" && armedOrder.kind === "move") {
      startOrder(resolved.move, armedOrder.card, armedOrder.bonusMax);
    } else if (resolved.kind === "strike") {
      startStrike(resolved.strike, armedOrder.card);
    }
  }

  // Begin playing a card. Placement cards (mobilise/commandeer) open their composer at once; a
  // strike card (shore_strike/volley) with a single option opens its strike composer directly;
  // other move/strike cards arm targeting mode (glow the card's options, await a tile click)
  // carrying the card context.
  function startCardPlay(play: LegalCardPlay) {
    setPreviewCard(null);
    if (play.placements && play.placements.length > 0) {
      const best = play.placements.reduce((a, b) => (b.pool > a.pool ? b : a));
      startPlacement(best, play.card);
      return;
    }
    if (
      (play.action === "bombard" || play.action === "siege") &&
      play.strikes &&
      play.strikes.length === 1
    ) {
      startStrike(play.strikes[0]!, play.card);
      return;
    }
    setComposer(null);
    setSelectedAreaId(null);
    if (play.moves && play.moves.length > 0) {
      setArmedOrder({
        kind: "move",
        type: play.action === "sail" ? "sail" : "advance",
        moves: play.moves,
        card: play.card,
        bonusMax: play.bonusMax
      });
    } else if (play.strikes && play.strikes.length > 0) {
      setArmedOrder({
        kind: "strike",
        type: play.action === "siege" ? "siege" : "bombard",
        strikes: play.strikes,
        card: play.card
      });
    }
  }

  // Cancel any in-progress order or targeting, returning to the palette.
  function cancelOrder() {
    setComposer(null);
    setArmedOrder(null);
  }

  // Adjust the assault bonus (ground/river_assault) on the active move composer (0..bonusMax).
  function adjustBonus(delta: number) {
    setComposer((prev) => {
      if (prev?.kind !== "move" || prev.bonusMax === undefined) {
        return prev;
      }
      const next = clamp((prev.bonus ?? 0) + delta, 0, prev.bonusMax);
      return { ...prev, bonus: next };
    });
  }

  // Begin a Siege Assault: the offered Advance into the sieged area, carrying the card.
  function startSiegeAssault() {
    const offer = game?.view.legal.siegeAssault;
    if (offer) {
      setSelectedAreaId(null);
      startOrder(offer, "siege_assault");
    }
  }

  // Adjust how many of an area's staged troops are catapults, bounded by the staged count
  // there and (move) the source's catapults / (placement) the space's catapult allowance.
  function adjustSiege(areaId: string, delta: number) {
    setComposer((prev) => {
      if (prev?.kind === "move") {
        const source = prev.sources.find((s) => s.areaId === areaId);
        const max = Math.min(source?.siegeMax ?? 0, prev.counts[areaId] ?? 0);
        const next = clamp((prev.siegeCounts[areaId] ?? 0) + delta, 0, max);
        return { ...prev, siegeCounts: { ...prev.siegeCounts, [areaId]: next } };
      }
      if (prev?.kind === "placement") {
        const others = sumCounts(prev.siegeCounts) - (prev.siegeCounts[areaId] ?? 0);
        const max = Math.min((prev.siegeMax ?? 0) - others, prev.counts[areaId] ?? 0);
        const next = clamp((prev.siegeCounts[areaId] ?? 0) + delta, 0, max);
        return { ...prev, siegeCounts: { ...prev.siegeCounts, [areaId]: next } };
      }
      return prev;
    });
  }

  // Adjust a staged count for a move source or placement target, clamped to its bound:
  // a move source keeps one unit; a placement is bounded by min(pool, reserve) overall. Its
  // staged catapults never exceed the staged count.
  function adjustCount(areaId: string, delta: number) {
    setComposer((prev) => {
      if (!prev) {
        return prev;
      }
      if (prev.kind === "move") {
        const source = prev.sources.find((s) => s.areaId === areaId);
        if (!source) {
          return prev;
        }
        const next = clamp((prev.counts[areaId] ?? 0) + delta, 0, source.max);
        return {
          ...prev,
          counts: { ...prev.counts, [areaId]: next },
          siegeCounts: {
            ...prev.siegeCounts,
            [areaId]: Math.min(prev.siegeCounts[areaId] ?? 0, next)
          }
        };
      }
      if (prev.kind === "placement") {
        if (!prev.targets.includes(areaId)) {
          return prev;
        }
        const cap = Math.min(prev.pool, prev.reserve);
        const others = Object.entries(prev.counts).reduce(
          (sum, [id, n]) => (id === areaId ? sum : sum + n),
          0
        );
        const next = clamp((prev.counts[areaId] ?? 0) + delta, 0, cap - others);
        return {
          ...prev,
          counts: { ...prev.counts, [areaId]: next },
          siegeCounts: {
            ...prev.siegeCounts,
            [areaId]: Math.min(prev.siegeCounts[areaId] ?? 0, next)
          }
        };
      }
      return prev;
    });
  }

  function selectStrikeTarget(areaId: string) {
    setComposer((prev) =>
      prev?.kind === "strike" && prev.targets.includes(areaId)
        ? { ...prev, targetAreaId: areaId }
        : prev
    );
  }

  // Tile selection. Inspection always updates AreaDetails. While composing a move, keep the gold
  // highlight pinned to the target rather than letting it follow source clicks. While a verb is
  // armed, a click on a candidate tile also resolves the order and opens its composer.
  function handleSelectArea(areaId: string) {
    if (composer?.kind !== "move") {
      setSelectedAreaId(areaId);
    }
    if (armedOrder) {
      resolveArmed(areaId);
    }
  }

  // A click on a glowing map tile during composition: pick the strike target, or stage a
  // unit for a move/placement (and mark it the active source for the stepper).
  function handleSourceClick(areaId: string) {
    if (!composer) {
      // A pending decision's tile: handleSelectArea already picked it.
      return;
    }
    if (composer?.kind === "strike") {
      selectStrikeTarget(areaId);
      return;
    }
    setActiveSourceId(areaId);
    adjustCount(areaId, 1);
  }

  async function handleConfirmOrder() {
    if (!game || !composer) {
      return;
    }
    const token = game.token;
    const command = buildCommand(composer);
    if (!command) {
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const response = await submitCommand(game.gameId, token, game.revision, command);
      if (response.view) {
        setGame({ ...game, revision: response.revision, view: response.view });
      }
      setEvents((previous) => appendEvents(previous, response.events, response.revision));
      setComposer(null);
      setArmedOrder(null);
      setSelectedAreaId(null);
    } catch (caught) {
      setError(apiErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handlePass() {
    if (!game) {
      return;
    }
    const token = game.token;

    setBusy(true);
    setError(null);
    try {
      const response = await submitCommand(game.gameId, token, game.revision, { type: "pass" });
      if (response.view) {
        setGame({ ...game, revision: response.revision, view: response.view });
      }
      setEvents((previous) => appendEvents(previous, response.events, response.revision));
    } catch (caught) {
      setError(apiErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  // Drive the paused combat, all submitted by the viewer (the responsible seat): "combatRoll"
  // throws the dice, "combatReroll" discards a card to re-throw, "combatResolve" applies the
  // reviewed result.
  async function submitCombat(
    action:
      | { type: "combatRoll"; card?: OperationCard }
      | { type: "combatResolve"; card?: OperationCard }
      | { type: "combatReroll"; card: OperationCard }
  ) {
    if (!game || !game.view.pendingCombat) {
      return;
    }
    const token = game.token;
    const pendingId = game.view.pendingCombat.id;
    setBusy(true);
    setError(null);
    try {
      const response = await submitCommand(game.gameId, token, game.revision, {
        ...action,
        pendingId
      });
      if (response.view) {
        setGame({ ...game, revision: response.revision, view: response.view });
      }
      setEvents((previous) => appendEvents(previous, response.events, response.revision));
    } catch (caught) {
      setError(apiErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  // Answer a pending decision (the Ship Strike "Shell again / Decline" follow-up).
  async function submitDecision(choice: PendingChoice) {
    if (!game || !game.view.pendingDecision) {
      return;
    }
    const token = game.token;
    const pendingId = game.view.pendingDecision.id;
    setBusy(true);
    setError(null);
    try {
      const response = await submitCommand(game.gameId, token, game.revision, {
        type: "choosePendingDecision",
        pendingId,
        choice
      });
      if (response.view) {
        setGame({ ...game, revision: response.revision, view: response.view });
      }
      setEvents((previous) => appendEvents(previous, response.events, response.revision));
    } catch (caught) {
      setError(apiErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  if (route.kind === "maps") {
    return <MapLibraryScreen />;
  }

  if (route.kind === "admin") {
    return <AdminScreen />;
  }

  if (route.kind === "editor") {
    return <EditorScreen mapId={route.mapId} />;
  }

  if (route.kind === "create") {
    return (
      <CreateGameScreen
        busy={busy}
        error={error}
        preselectMapId={route.map}
        onCreate={handleCreate}
      />
    );
  }

  if (!game) {
    return (
      <main className="app-shell app-empty">
        <section className="start-panel" aria-label="Loading game">
          {busy ? (
            <p className="muted">Loading game…</p>
          ) : error ? (
            <p className="error-text">{error}</p>
          ) : (
            <p className="muted">Game not found.</p>
          )}
          <button type="button" className="secondary-action" onClick={() => navigateTo("/")}>
            New game
          </button>
        </section>
      </main>
    );
  }

  const viewerSeatInfo = game.seatInfo.find((s) => s.seat === game.view.viewerSeat);
  // Only the *invited* opponent (the one who opened the open seat's link) claims it. A creator
  // "viewing as" the still-open second seat changes game.token, not route.token, so they play it.
  if (
    route.kind === "game" &&
    !game.spectating &&
    route.token === game.token &&
    viewerSeatInfo?.status === "open"
  ) {
    return (
      <ClaimSeatPrompt
        seatInfo={game.seatInfo}
        viewerSeat={game.view.viewerSeat}
        busy={busy}
        error={error}
        onClaim={handleClaim}
      />
    );
  }

  const isViewerActive = game.view.activeSeat === game.view.viewerSeat;

  // The seat currently on the clock, and whether it's the AI — drives the "Computer is
  // thinking…" indicator in the PlayersPanel.
  const clockSeat = onClockSeat(game.view);
  // Whose-turn highlights follow the clock, so a defender owing a combat roll lights up.
  const turnSeat = clockSeat ?? game.view.activeSeat;
  const thinkingSeat =
    clockSeat && game.seatInfo.find((s) => s.seat === clockSeat)?.controller === "ai"
      ? clockSeat
      : null;

  // Resolvers for the event log: seat -> player name, tile id -> human area label.
  const eventLookup: EventLookup = {
    seatName: (seat) => seatDisplayName(seat, game.seatInfo),
    areaName: (tileId) => {
      const area = getMap(game.view.mapId).areas[tileId];
      return area ? describeArea(area) : "an area";
    }
  };

  // The engine always sets `winner` alongside `status: "complete"` (see engine resolve.ts /
  // scoring.ts evaluateGameEnd), so the "" fallback here — and the unguarded winnerName in the
  // completed-game banner below — is only a defence against a future refactor decoupling them.
  const winnerName = game.view.winner ? seatDisplayName(game.view.winner, game.seatInfo) : "";

  // A paused combat replaces the order bar with the roll step.
  const pendingCombat = game.view.pendingCombat;
  const combatAreaLabel = pendingCombat
    ? describeArea(getMap(game.view.mapId).areas[pendingCombat.area]!)
    : "";
  // For advance/sail, the attackers are held off-board; surface them on the contested tile
  // so both sides are visible during combat (the defender is already on the board).
  const pendingAttack =
    pendingCombat && (pendingCombat.kind === "advance" || pendingCombat.kind === "sail")
      ? {
          area: pendingCombat.area,
          seat: pendingCombat.attacker,
          unit: pendingCombat.unit,
          count: pendingCombat.attackers ?? 0,
          siege: pendingCombat.attackerSiege ?? 0
        }
      : null;

  // During a move, the gold highlight stays on the target; the stepper and the solid source
  // ring follow the active source instead.
  const isMove = composer?.kind === "move";
  const goldAreaId = isMove ? composer.targetAreaId : (pickedDecision?.id ?? selectedAreaId);
  const stepperAreaId = isMove ? activeSourceId : selectedAreaId;
  const mapActiveSourceId = isMove ? activeSourceId : null;

  const armedLabel = armedOrder
    ? armedOrder.card
      ? cardLabel(armedOrder.card)
      : VERB[armedOrder.type]
    : null;

  const openSeat = game.seatInfo.find((s) => s.status === "open" && s.controller !== "ai");
  const openSeatToken = openSeat
    ? game.heldSeats.find((held) => held.seat === openSeat.seat)?.token
    : undefined;
  const inviteLink = openSeatToken
    ? inviteUrl(window.location.origin, game.gameId, openSeatToken)
    : null;

  return (
    <main className="app-shell" data-active-seat={turnSeat}>
      <section
        className="game-layout"
        ref={layoutRef}
        style={
          {
            "--panel-width": `${panelFit.panelWidth}px`,
            ...(panelFit.boardMaxWidth !== null
              ? { "--board-max-width": `${panelFit.boardMaxWidth}px` }
              : {})
          } as CSSProperties
        }
      >
        <header className="top-bar">
          <div className="title-block">
            {/* The live instruction, promoted to the primary "general's order" line. The game
              title lives in the browser tab + start screen, kept out of the bar to save height. */}
            <p className="command-prompt">{game.view.prompt}</p>
          </div>
          <div className="scoreboard" aria-label="Game status">
            <div className="scoreboard-main">
              <span className={`score score-red${turnSeat === "red" ? " is-active" : ""}`}>
                {game.view.initiative === "red" ? <InitiativeBadge side="red" /> : null}
                <span className="score-side">Red</span>
                <span className="score-marker" aria-hidden="true" />
                <span className="score-vp">{game.view.victoryPoints.red}</span>
              </span>
              <span className="score-dash" aria-hidden="true">
                —
              </span>
              <span className={`score score-black${turnSeat === "black" ? " is-active" : ""}`}>
                <span className="score-vp">{game.view.victoryPoints.black}</span>
                <span className="score-marker" aria-hidden="true" />
                <span className="score-side">Black</span>
                {game.view.initiative === "black" ? <InitiativeBadge side="black" /> : null}
              </span>
              <span className="round-meta">
                <span className="round-line">
                  <span className="round-no">Round {game.view.round}</span>
                  <span className="round-total">/ {game.view.maxRounds}</span>
                </span>
                <span className="phase-name">{phaseLabel(game.view.phase)}</span>
              </span>
            </div>
            {/* Commander-remaining pips on their own row so the info line above stays within a
              phone-width top bar. Red aligns left, Black right, mirroring the score line. */}
            <div className="scoreboard-pips">
              <span className="score-red">
                <CommanderPips
                  total={game.view.commandersTotal.red}
                  remaining={game.view.commandersRemaining.red}
                />
              </span>
              <span className="score-black">
                <CommanderPips
                  total={game.view.commandersTotal.black}
                  remaining={game.view.commandersRemaining.black}
                />
              </span>
            </div>
          </div>
        </header>
        <div className="board-column">
          <TerrainPicker
            options={terrain.options}
            selectedKey={terrain.selectedKey}
            onSelect={terrain.select}
          />
          <MapBoard
            mapId={game.view.mapId}
            areas={game.view.areas}
            selectedAreaId={goldAreaId}
            actionSpaces={game.view.actionSpaces}
            onSelectArea={handleSelectArea}
            legalTargetIds={legalTargetIds}
            sourceIds={sourceIds}
            onSourceClick={handleSourceClick}
            flashAreaIds={flashAreaIds}
            stagedCounts={stagedCounts}
            activeSourceId={mapActiveSourceId}
            pendingAttack={pendingAttack}
            terrainUrl={terrain.terrainUrl}
            bonuses={game.view.bonuses}
          />

          {/* The order controls: under the map, or (landscape) in the right column. */}
          <div className="action-slot">
            {pendingCombat ? (
              <CombatPanel
                pendingCombat={pendingCombat}
                areaLabel={combatAreaLabel}
                canRoll={game.view.legal.canRollCombat}
                canResolve={game.view.legal.canResolveCombat}
                canReroll={game.view.legal.canRerollCombat}
                canAmbush={game.view.legal.canAmbush}
                canTakeCover={game.view.legal.canTakeCover}
                busy={busy}
                onRoll={() => submitCombat({ type: "combatRoll" })}
                onRollAmbush={() => submitCombat({ type: "combatRoll", card: "ambush" })}
                onResolve={() => submitCombat({ type: "combatResolve" })}
                onTakeCover={() => submitCombat({ type: "combatResolve", card: "take_cover" })}
              />
            ) : game.view.pendingDecision && !(composer && game.view.legal.siegeAssault) ? (
              <PendingDecisionPanel
                decision={game.view.pendingDecision}
                busy={busy}
                onChoose={submitDecision}
                primaryAction={
                  game.view.legal.siegeAssault
                    ? { label: "Assault", onClick: startSiegeAssault }
                    : undefined
                }
                tileChoices={decisionTiles}
                pickedChoice={pickedDecision}
                confirmLabel={
                  game.view.pendingDecision.kind === "shipStrike"
                    ? "Confirm Shell"
                    : game.view.pendingDecision.kind === "selectCombat"
                      ? "Resolve battle"
                      : "Confirm"
                }
              />
            ) : game.view.status === "complete" ? (
              <div className="game-over-banner" role="status">
                <span className="game-over-banner-text">
                  Game over &mdash; {winnerName} wins {game.view.victoryPoints.red}&ndash;
                  {game.view.victoryPoints.black}
                </span>
                <button
                  type="button"
                  className="secondary-action"
                  onClick={() => setDismissedEndFor(null)}
                >
                  Show result
                </button>
              </div>
            ) : game.view.status === "abandoned" ? (
              <div className="game-over-banner" role="status">
                <span className="game-over-banner-text">Game abandoned</span>
              </div>
            ) : game.spectating ? (
              <div className="spectating-banner" role="status">
                Spectating
              </div>
            ) : (
              <ActionBar
                composer={composer}
                isViewerActive={isViewerActive}
                busy={busy}
                viewerSeat={game.view.viewerSeat}
                selectedAreaId={stepperAreaId}
                availability={availability}
                armedLabel={armedLabel}
                placements={placements}
                plans={game.view.legal.plans}
                showSiege={game.view.legal.spaces.some((space) => space.type === "siege")}
                onArmVerb={armVerb}
                onStartPlacement={startPlacement}
                onStartPlan={startPlan}
                onPass={handlePass}
                onAdjust={adjustCount}
                onAdjustBonus={adjustBonus}
                onAdjustSiege={adjustSiege}
                onConfirm={handleConfirmOrder}
                onCancel={cancelOrder}
              />
            )}
          </div>
        </div>

        <div
          className="layout-divider"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize map and panel"
          onPointerDown={handleDividerPointerDown}
          onPointerMove={handleDividerPointerMove}
          onPointerUp={handleDividerPointerUp}
          onDoubleClick={panelFit.reset}
          title="Drag to resize · double-click to fit the map"
        />

        <aside className="side-panel" aria-label="Command panel">
          <PlayersPanel
            seatInfo={game.seatInfo}
            heldSeats={game.heldSeats.map((held) => held.seat)}
            viewerSeat={game.view.viewerSeat}
            activeSeat={turnSeat}
            inviteLink={inviteLink}
            spectating={game.spectating}
            spectatorLink={spectatorInfo?.link ?? null}
            spectatorCount={spectatorInfo?.count ?? 0}
            busy={busy}
            onSwitchSeat={handleSwitchSeat}
            thinkingSeat={thinkingSeat}
          />

          <section className="panel-section panel-hand">
            {game.spectating ? (
              <p className="spectator-hands">
                Cards in hand: Red {game.view.handCounts?.red ?? 0} · Black{" "}
                {game.view.handCounts?.black ?? 0}
              </p>
            ) : (
              <Hand
                hand={game.view.hand}
                opponentHandCount={game.view.opponentHandCount}
                canReroll={game.view.legal.canRerollCombat}
                playableCards={playableCards}
                onPreview={setPreviewCard}
                rulesetId={game.view.rulesetId}
              />
            )}
          </section>

          <section className="panel-section">
            <h2>{selectedMapArea ? describeArea(selectedMapArea) : "Select an area"}</h2>
            {selectedArea && selectedMapArea ? (
              <AreaDetails area={selectedArea} mapArea={selectedMapArea} view={game.view} />
            ) : (
              <p className="muted">Tap an area on the map to see its details.</p>
            )}
          </section>

          <GameLog
            entries={logEntries}
            lookup={eventLookup}
            viewerSeat={game.spectating ? null : game.view.viewerSeat}
            chatEnabled={chatOn && !game.spectating}
            onSend={handleSendChat}
          />

          {game.spectating ? null : (
            <button
              type="button"
              className="secondary-action"
              onClick={() => {
                forgetGame(game.gameId);
                navigateTo("/");
              }}
            >
              Clear local game
            </button>
          )}

          {error ? <p className="error-text">{error}</p> : null}
        </aside>
      </section>

      {previewCard ? (
        <CardPreview
          card={previewCard}
          canReroll={game.view.legal.canRerollCombat}
          canPlay={playableCards.has(previewCard)}
          busy={busy}
          onDiscard={(card) => {
            setPreviewCard(null);
            void submitCombat({ type: "combatReroll", card });
          }}
          onPlay={(card) => {
            const play = cardPlays.find((p) => p.card === card);
            if (play) {
              startCardPlay(play);
            }
          }}
          onClose={() => setPreviewCard(null)}
        />
      ) : null}

      {game.view.status === "complete" && game.view.winner && dismissedEndFor !== game.gameId ? (
        <GameOverOverlay
          winnerName={winnerName}
          winnerSeat={game.view.winner}
          endReason={game.view.endReason}
          redVp={game.view.victoryPoints.red}
          blackVp={game.view.victoryPoints.black}
          onNewGame={() => navigateTo("/")}
          onDismiss={() => setDismissedEndFor(game.gameId)}
        />
      ) : null}
    </main>
  );
}

/** Build the engine Command for the composed order, or null if nothing is staged yet
 *  (no units chosen / no strike target). */
function buildCommand(composer: ComposerState): Command | null {
  switch (composer.kind) {
    case "move": {
      const moves = composer.sources
        .map((s) => ({
          from: s.areaId,
          count: composer.counts[s.areaId] ?? 0,
          ...(composer.siegeCounts[s.areaId] ? { siege: composer.siegeCounts[s.areaId] } : {})
        }))
        .filter((m) => m.count > 0);
      if (moves.length === 0) {
        return null;
      }
      // advance and sail share the same { spaceId, moves } payload. An assault card also carries
      // its 0–2 reserve bonus; counterattack (no bonusMax) carries only the card.
      const cardFields = composer.card
        ? {
            card: composer.card,
            ...(composer.bonusMax !== undefined ? { cardBonus: composer.bonus ?? 0 } : {})
          }
        : {};
      return { type: composer.type, spaceId: composer.spaceId, moves, ...cardFields } as Command;
    }
    case "placement": {
      const placements = composer.targets
        .map((area) => ({
          area,
          count: composer.counts[area] ?? 0,
          ...(composer.siegeCounts[area] ? { siege: composer.siegeCounts[area] } : {})
        }))
        .filter((p) => p.count > 0);
      if (placements.length === 0) {
        return null;
      }
      return {
        type: composer.type,
        spaceId: composer.spaceId,
        placements,
        ...(composer.card ? { card: composer.card } : {})
      } as Command;
    }
    case "strike":
      return composer.targetAreaId
        ? ({
            type: composer.type,
            spaceId: composer.spaceId,
            targetAreaId: composer.targetAreaId,
            ...(composer.card ? { card: composer.card } : {})
          } as Command)
        : null;
    case "plan":
      return { type: "plan", spaceId: composer.spaceId };
  }
}

/** Append a command response's events (all produced at `revision`) to the chronological log. */
function appendEvents(
  previous: LoggedEvent[],
  events: PlayerGameEvent[] | undefined,
  revision: number
): LoggedEvent[] {
  return events && events.length > 0
    ? [...previous, ...events.map((event) => ({ event, revision }))]
    : previous;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** Title-case a phase id ("deploy" → "Deploy") for the scoreboard's secondary line. */
function phaseLabel(phase: string): string {
  return phase.length === 0 ? phase : phase[0]!.toUpperCase() + phase.slice(1);
}

/** A gold war-banner glyph marking the seat that holds initiative (first move next round +
 *  the final-VP tiebreak). The glyph is decorative; the label is read by screen readers. */
function InitiativeBadge({ side }: { side: SeatId }) {
  const label = `${capitalizeSeat(side)} holds initiative`;
  return (
    <span className="score-initiative" title={label}>
      <span aria-hidden="true">⚑</span>
      <span className="visually-hidden">{label}</span>
    </span>
  );
}
