import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  FlatList,
  Image,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import * as DocumentPicker from "expo-document-picker";
import * as Haptics from "expo-haptics";
import {
  Check,
  Disc3,
  FileAudio,
  ListMusic,
  Play,
  Plus,
  Search,
  Trash2,
  Tv,
} from "lucide-react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { GlassSurface } from "@/components/ui/GlassSurface";
import { PressableScale } from "@/components/ui/PressableScale";
import { TYPOGRAPHY } from "@/constants/theme";
import { useApp } from "@/contexts/AppContext";
import { formatDurationSeconds } from "@/lib/youtube";
import {
  MAX_MP3_BYTES,
  activatePlaylistAsFallback,
  addTrackToPlaylist,
  addYoutubeTrackToCatalog,
  createVenuePlaylist,
  deleteCatalogTrack,
  fetchFallbackTrackIds,
  fetchPlaylistTrackIds,
  fetchVenuePlaylists,
  getSignedTrackAudioUrl,
  proposeTrack,
  saveFallbackTrackIds,
  searchVenueCatalog,
  uploadMp3Track,
} from "@/services/api";
import { mobileDspEngine } from "@/services/dsp-engine";
import type { TrackItem, TrackPlaylist } from "@/types";

type CatalogTab = "tracks" | "playlists" | "fallback" | "add";

export default function CabinaCatalogScreen() {
  const insets = useSafeAreaInsets();
  const { nightState, venueSlug, palette, breakUiEnabled, showToast, refreshNightState } =
    useApp();

  const venueId = nightState?.venue.id ?? null;

  const [tab, setTab] = useState<CatalogTab>("tracks");
  const [tracks, setTracks] = useState<TrackItem[]>([]);
  const [playlists, setPlaylists] = useState<TrackPlaylist[]>([]);
  const [fallbackIds, setFallbackIds] = useState<string[]>([]);
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const [selectedPlaylistTrackIds, setSelectedPlaylistTrackIds] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState(false);

  // Add YouTube form
  const [ytUrl, setYtUrl] = useState("");
  const [ytTitle, setYtTitle] = useState("");
  const [ytArtist, setYtArtist] = useState("");

  // Add MP3 form
  const [pickedMp3, setPickedMp3] = useState<{
    uri: string;
    name: string;
    size?: number | null;
    mimeType?: string | null;
  } | null>(null);
  const [mp3Title, setMp3Title] = useState("");
  const [mp3Artist, setMp3Artist] = useState("");

  // Create Playlist form
  const [newPlaylistName, setNewPlaylistName] = useState("");

  const loadAll = useCallback(async () => {
    if (!venueId) return;
    setRefreshing(true);
    try {
      const [cat, pls, fbIds] = await Promise.all([
        searchVenueCatalog(venueId, ""),
        fetchVenuePlaylists(venueId),
        fetchFallbackTrackIds(venueId),
      ]);
      setTracks(cat);
      setPlaylists(pls);
      setFallbackIds(fbIds);
      if (pls.length > 0 && !selectedPlaylistId) {
        setSelectedPlaylistId(pls[0]!.id);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Error cargando catálogo");
    } finally {
      setRefreshing(false);
    }
  }, [venueId, selectedPlaylistId, showToast]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (!selectedPlaylistId) {
      setSelectedPlaylistTrackIds([]);
      return;
    }
    void fetchPlaylistTrackIds(selectedPlaylistId)
      .then(setSelectedPlaylistTrackIds)
      .catch(() => setSelectedPlaylistTrackIds([]));
  }, [selectedPlaylistId]);

  const filteredTracks = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return tracks;
    return tracks.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        t.artist.toLowerCase().includes(q),
    );
  }, [tracks, query]);

  const fallbackTracks = useMemo(() => {
    const byId = new Map(tracks.map((t) => [t.id, t]));
    return fallbackIds
      .map((id) => byId.get(id))
      .filter((item): item is TrackItem => Boolean(item));
  }, [tracks, fallbackIds]);

  const handleToggleFallback = async (trackId: string) => {
    if (!venueId || busy) return;
    setBusy(true);
    try {
      const exists = fallbackIds.includes(trackId);
      const nextIds = exists
        ? fallbackIds.filter((id) => id !== trackId)
        : [...fallbackIds, trackId];
      await saveFallbackTrackIds(venueId, nextIds);
      setFallbackIds(nextIds);
      void Haptics.selectionAsync();
      showToast(
        exists ? "Quitada del respaldo automático" : "Agregada al respaldo (Fallback)",
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Error actualizando fallback");
    } finally {
      setBusy(false);
    }
  };

  const handleEnqueueTrack = async (track: TrackItem) => {
    if (!venueSlug || busy) return;
    setBusy(true);
    try {
      await proposeTrack({
        slug: venueSlug,
        trackId: track.id,
        title: track.title,
        artist: track.artist,
        durationSeconds: track.durationSeconds,
        youtubeVideoId: track.youtubeVideoId ?? undefined,
        thumbnailUrl: track.thumbnailUrl ?? undefined,
        guestName: "Cabina",
      });
      await refreshNightState();
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showToast(`"${track.title}" sumada a la noche`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "No se pudo encolar");
    } finally {
      setBusy(false);
    }
  };

  const handleAuditionMp3Dsp = async (track: TrackItem) => {
    if (!track.storagePath) return;
    try {
      const url = await getSignedTrackAudioUrl(track.storagePath);
      const ok = await mobileDspEngine.playSignedAudioUrl(url);
      if (ok) {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        showToast(`Audicionando "${track.title}" con EQ DSP activo`);
      } else {
        showToast("Solo se puede preescuchar audio nativo en iOS/Android dev-client");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "No se pudo reproducir audio");
    }
  };

  const handleDeleteTrack = async (track: TrackItem) => {
    if (busy) return;
    setBusy(true);
    try {
      await deleteCatalogTrack(track.id);
      setTracks((prev) => prev.filter((item) => item.id !== track.id));
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      showToast(`"${track.title}" eliminada del catálogo`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "No se pudo eliminar");
    } finally {
      setBusy(false);
    }
  };

  const handleAddYoutube = async () => {
    if (!venueId || busy) return;
    if (!ytUrl.trim() || !ytTitle.trim()) {
      showToast("Ingresá enlace de YouTube y título.");
      return;
    }
    setBusy(true);
    try {
      const created = await addYoutubeTrackToCatalog({
        venueId,
        youtubeUrlOrId: ytUrl,
        title: ytTitle,
        artist: ytArtist || "YouTube",
      });
      setTracks((prev) => [created, ...prev]);
      setYtUrl("");
      setYtTitle("");
      setYtArtist("");
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showToast("Tema de YouTube guardado en catálogo");
      setTab("tracks");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Error agregando YouTube");
    } finally {
      setBusy(false);
    }
  };

  const handlePickMp3 = async () => {
    try {
      const res = await DocumentPicker.getDocumentAsync({
        type: ["audio/mpeg", "audio/mp3", "audio/*"],
        copyToCacheDirectory: true,
        multiple: false,
      });
      if (res.canceled || !res.assets?.[0]) return;
      const asset = res.assets[0];
      if (asset.size && asset.size > MAX_MP3_BYTES) {
        showToast("El MP3 supera el máximo de 25 MB.");
        return;
      }
      setPickedMp3({
        uri: asset.uri,
        name: asset.name,
        size: asset.size,
        mimeType: asset.mimeType,
      });
      if (!mp3Title.trim()) {
        setMp3Title(asset.name.replace(/\.mp3$/i, ""));
      }
    } catch {
      showToast("No se pudo abrir el selector de archivos.");
    }
  };

  const handleUploadMp3 = async () => {
    if (!venueId || !pickedMp3 || busy) return;
    if (!mp3Title.trim()) {
      showToast("Escribí el título del tema MP3.");
      return;
    }
    setBusy(true);
    try {
      const uploaded = await uploadMp3Track({
        venueId,
        fileUri: pickedMp3.uri,
        fileName: pickedMp3.name,
        fileSizeBytes: pickedMp3.size,
        mimeType: pickedMp3.mimeType,
        title: mp3Title,
        artist: mp3Artist || "Audio local",
      });
      setTracks((prev) => [uploaded, ...prev]);
      setPickedMp3(null);
      setMp3Title("");
      setMp3Artist("");
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showToast("MP3 subido con bucket privado y URL firmada");
      setTab("tracks");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Error subiendo MP3");
    } finally {
      setBusy(false);
    }
  };

  const handleCreatePlaylist = async () => {
    if (!venueId || !newPlaylistName.trim() || busy) return;
    setBusy(true);
    try {
      const created = await createVenuePlaylist(venueId, newPlaylistName);
      setPlaylists((prev) => [created, ...prev]);
      setSelectedPlaylistId(created.id);
      setNewPlaylistName("");
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showToast(`Playlist "${created.name}" creada`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "No se pudo crear playlist");
    } finally {
      setBusy(false);
    }
  };

  const handleActivatePlaylist = async (playlistId: string) => {
    if (!venueSlug || busy) return;
    setBusy(true);
    try {
      await activatePlaylistAsFallback(venueSlug, playlistId);
      await loadAll();
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showToast("Playlist activada como música de respaldo en TV");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "No se pudo activar playlist");
    } finally {
      setBusy(false);
    }
  };

  const handleAddTrackToSelectedPlaylist = async (trackId: string) => {
    if (!selectedPlaylistId || busy) return;
    setBusy(true);
    try {
      await addTrackToPlaylist(selectedPlaylistId, trackId);
      setSelectedPlaylistTrackIds((prev) =>
        prev.includes(trackId) ? prev : [...prev, trackId],
      );
      void Haptics.selectionAsync();
      showToast("Tema guardado en playlist");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Error agregando a playlist");
    } finally {
      setBusy(false);
    }
  };

  const renderTrackRow = ({ item }: { item: TrackItem }) => {
    const inFallback = fallbackIds.includes(item.id);
    const inPlaylist = selectedPlaylistTrackIds.includes(item.id);

    return (
      <View
        style={[
          styles.trackCard,
          { backgroundColor: palette.card, borderColor: palette.cardBorder },
        ]}
      >
        {item.thumbnailUrl ? (
          <Image source={{ uri: item.thumbnailUrl }} style={styles.thumb} />
        ) : (
          <View
            style={[
              styles.thumb,
              {
                backgroundColor: palette.subtle,
                alignItems: "center",
                justifyContent: "center",
              },
            ]}
          >
            <Disc3 size={18} color={palette.textMuted} />
          </View>
        )}

        <View style={{ flex: 1, gap: 2 }}>
          <Text
            style={[TYPOGRAPHY.headline, { color: palette.text }]}
            numberOfLines={breakUiEnabled ? undefined : 1}
          >
            {item.title}
          </Text>
          <Text
            style={[TYPOGRAPHY.subhead, { color: palette.textMuted }]}
            numberOfLines={1}
          >
            {item.artist} · {formatDurationSeconds(item.durationSeconds)} ·{" "}
            {item.source === "upload" ? "MP3" : "YT"}
          </Text>
        </View>

        <View style={styles.trackActions}>
          {item.source === "upload" && item.storagePath ? (
            <PressableScale
              accessibilityLabel="Escuchar MP3 con EQ"
              onPress={() => void handleAuditionMp3Dsp(item)}
              style={[styles.miniBtn, { backgroundColor: palette.accentMuted }]}
            >
              <Play size={14} color={palette.accent} />
            </PressableScale>
          ) : null}

          <PressableScale
            accessibilityLabel="Enviar a la noche"
            onPress={() => void handleEnqueueTrack(item)}
            style={[styles.miniBtn, { backgroundColor: palette.subtle }]}
          >
            <Plus size={16} color={palette.text} />
          </PressableScale>

          <PressableScale
            accessibilityLabel="Alternar respaldo"
            onPress={() => void handleToggleFallback(item.id)}
            style={[
              styles.miniBtn,
              {
                backgroundColor: inFallback ? palette.accentMuted : palette.subtle,
              },
            ]}
          >
            {inFallback ? (
              <Check size={15} color={palette.accent} />
            ) : (
              <ListMusic size={15} color={palette.textMuted} />
            )}
          </PressableScale>

          {selectedPlaylistId ? (
            <PressableScale
              accessibilityLabel="Sumar a playlist seleccionada"
              onPress={() => void handleAddTrackToSelectedPlaylist(item.id)}
              style={[
                styles.miniBtn,
                {
                  backgroundColor: inPlaylist
                    ? "rgba(34,197,94,0.16)"
                    : palette.subtle,
                },
              ]}
            >
              <Text
                style={[
                  TYPOGRAPHY.caption,
                  { color: inPlaylist ? palette.emerald : palette.textMuted },
                ]}
              >
                PL
              </Text>
            </PressableScale>
          ) : null}

          <PressableScale
            accessibilityLabel="Eliminar del catálogo"
            onPress={() => void handleDeleteTrack(item)}
            style={[styles.miniBtn, { backgroundColor: "rgba(239,68,68,0.12)" }]}
          >
            <Trash2 size={15} color={palette.red} />
          </PressableScale>
        </View>
      </View>
    );
  };

  return (
    <View style={[styles.root, { backgroundColor: palette.canvas }]}>
      <View style={{ paddingTop: insets.top + 8, paddingHorizontal: 16, gap: 12 }}>
        <View style={styles.headerRow}>
          <View>
            <Text style={[TYPOGRAPHY.screenTitle, { color: palette.text }]}>
              Catálogo y MP3
            </Text>
            <Text style={[TYPOGRAPHY.subhead, { color: palette.textMuted }]}>
              {tracks.length} temas · {playlists.length} playlists · {fallbackIds.length} respaldo
            </Text>
          </View>
        </View>

        {/* Sub-tabs */}
        <View
          style={[
            styles.tabsBar,
            { backgroundColor: palette.subtle, borderColor: palette.cardBorder },
          ]}
        >
          {(
            [
              ["tracks", "Temas"],
              ["playlists", "Playlists"],
              ["fallback", "Respaldo"],
              ["add", "+ Agregar"],
            ] as const
          ).map(([key, label]) => {
            const active = tab === key;
            return (
              <PressableScale
                key={key}
                onPress={() => setTab(key)}
                style={[
                  styles.tabBtn,
                  active ? { backgroundColor: palette.card } : undefined,
                ]}
              >
                <Text
                  style={[
                    TYPOGRAPHY.caption,
                    { color: active ? palette.text : palette.textMuted },
                  ]}
                >
                  {label}
                </Text>
              </PressableScale>
            );
          })}
        </View>

        {tab === "tracks" ? (
          <View
            style={[
              styles.searchBox,
              { backgroundColor: palette.card, borderColor: palette.cardBorder },
            ]}
          >
            <Search size={17} color={palette.textMuted} />
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder="Filtrar catálogo del salón..."
              placeholderTextColor={palette.textTertiary}
              style={[styles.searchInput, { color: palette.text }]}
            />
          </View>
        ) : null}
      </View>

      {tab === "tracks" ? (
        <FlatList
          data={filteredTracks}
          keyExtractor={(item) => item.id}
          renderItem={renderTrackRow}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => void loadAll()}
              tintColor={palette.accent}
            />
          }
          contentContainerStyle={{
            paddingHorizontal: 16,
            paddingTop: 10,
            paddingBottom: insets.bottom + 150,
            gap: 8,
          }}
        />
      ) : null}

      {tab === "playlists" ? (
        <KeyboardAwareScrollView
          contentContainerStyle={{
            padding: 16,
            paddingBottom: insets.bottom + 150,
            gap: 12,
          }}
        >
          <GlassSurface style={styles.formCard}>
            <Text style={[TYPOGRAPHY.headline, { color: palette.text }]}>
              Nueva Playlist del Salón
            </Text>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <TextInput
                value={newPlaylistName}
                onChangeText={setNewPlaylistName}
                placeholder="Ej: Previa Viernes"
                placeholderTextColor={palette.textTertiary}
                style={[
                  styles.input,
                  {
                    flex: 1,
                    backgroundColor: palette.subtle,
                    color: palette.text,
                    borderColor: palette.cardBorder,
                  },
                ]}
              />
              <PressableScale
                disabled={busy}
                onPress={() => void handleCreatePlaylist()}
                style={[styles.primaryBtn, { backgroundColor: palette.accent }]}
              >
                <Text style={[TYPOGRAPHY.caption, { color: "#FFFFFF" }]}>Crear</Text>
              </PressableScale>
            </View>
          </GlassSurface>

          {playlists.map((pl) => {
            const selected = pl.id === selectedPlaylistId;
            return (
              <GlassSurface
                key={pl.id}
                style={[
                  styles.plCard,
                  selected ? { borderColor: palette.accent } : undefined,
                ]}
              >
                <View style={{ flex: 1 }}>
                  <Text style={[TYPOGRAPHY.headline, { color: palette.text }]}>
                    {pl.name}
                  </Text>
                  <Text style={[TYPOGRAPHY.caption, { color: palette.textMuted }]}>
                    {selected
                      ? `${selectedPlaylistTrackIds.length} canciones asignadas`
                      : "Tocá seleccionar para sumar temas desde Catálogo"}
                  </Text>
                </View>

                <PressableScale
                  onPress={() => setSelectedPlaylistId(pl.id)}
                  style={[
                    styles.secondaryBtn,
                    {
                      backgroundColor: selected
                        ? palette.accentMuted
                        : palette.subtle,
                    },
                  ]}
                >
                  <Text
                    style={[
                      TYPOGRAPHY.caption,
                      { color: selected ? palette.accent : palette.text },
                    ]}
                  >
                    {selected ? "Activa" : "Editar"}
                  </Text>
                </PressableScale>

                <PressableScale
                  disabled={busy}
                  onPress={() => void handleActivatePlaylist(pl.id)}
                  style={[styles.primaryBtn, { backgroundColor: palette.accent }]}
                >
                  <Text style={[TYPOGRAPHY.caption, { color: "#FFFFFF" }]}>
                    Usar TV
                  </Text>
                </PressableScale>
              </GlassSurface>
            );
          })}
        </KeyboardAwareScrollView>
      ) : null}

      {tab === "fallback" ? (
        <FlatList
          data={fallbackTracks}
          keyExtractor={(item) => item.id}
          ListHeaderComponent={
            <GlassSurface style={{ marginBottom: 10 }}>
              <Text style={[TYPOGRAPHY.headline, { color: palette.text }]}>
                Música automática de respaldo
              </Text>
              <Text style={[TYPOGRAPHY.subhead, { color: palette.textMuted, marginTop: 4 }]}>
                Suena en el Smart TV cada vez que se vacía la cola de votación de tus clientes.
              </Text>
            </GlassSurface>
          }
          renderItem={({ item, index }) => (
            <View
              style={[
                styles.trackCard,
                { backgroundColor: palette.card, borderColor: palette.cardBorder },
              ]}
            >
              <Text style={[TYPOGRAPHY.caption, TYPOGRAPHY.tabular, { color: palette.textMuted }]}>
                #{index + 1}
              </Text>
              <View style={{ flex: 1 }}>
                <Text style={[TYPOGRAPHY.headline, { color: palette.text }]} numberOfLines={1}>
                  {item.title}
                </Text>
                <Text style={[TYPOGRAPHY.subhead, { color: palette.textMuted }]} numberOfLines={1}>
                  {item.artist}
                </Text>
              </View>
              <PressableScale
                onPress={() => void handleToggleFallback(item.id)}
                style={[styles.miniBtn, { backgroundColor: "rgba(239,68,68,0.12)" }]}
              >
                <Trash2 size={15} color={palette.red} />
              </PressableScale>
            </View>
          )}
          contentContainerStyle={{
            padding: 16,
            paddingBottom: insets.bottom + 150,
            gap: 8,
          }}
        />
      ) : null}

      {tab === "add" ? (
        <KeyboardAwareScrollView
          contentContainerStyle={{
            padding: 16,
            paddingBottom: insets.bottom + 150,
            gap: 14,
          }}
        >
          {/* YouTube Import */}
          <GlassSurface style={styles.formCard}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Tv size={18} color={palette.red} />
              <Text style={[TYPOGRAPHY.sectionTitle, { color: palette.text }]}>
                Agregar desde YouTube
              </Text>
            </View>

            <TextInput
              value={ytUrl}
              onChangeText={setYtUrl}
              placeholder="URL o ID de YouTube (11 caracteres)"
              placeholderTextColor={palette.textTertiary}
              autoCapitalize="none"
              style={[
                styles.input,
                {
                  backgroundColor: palette.subtle,
                  color: palette.text,
                  borderColor: palette.cardBorder,
                },
              ]}
            />
            <TextInput
              value={ytTitle}
              onChangeText={setYtTitle}
              placeholder="Título de la canción"
              placeholderTextColor={palette.textTertiary}
              style={[
                styles.input,
                {
                  backgroundColor: palette.subtle,
                  color: palette.text,
                  borderColor: palette.cardBorder,
                },
              ]}
            />
            <TextInput
              value={ytArtist}
              onChangeText={setYtArtist}
              placeholder="Artista / Banda"
              placeholderTextColor={palette.textTertiary}
              style={[
                styles.input,
                {
                  backgroundColor: palette.subtle,
                  color: palette.text,
                  borderColor: palette.cardBorder,
                },
              ]}
            />
            <PressableScale
              disabled={busy}
              onPress={() => void handleAddYoutube()}
              style={[styles.fullBtn, { backgroundColor: palette.accent }]}
            >
              <Text style={[TYPOGRAPHY.headline, { color: "#FFFFFF" }]}>
                Guardar YouTube al Catálogo
              </Text>
            </PressableScale>
          </GlassSurface>

          {/* MP3 Upload <= 25 MB */}
          <GlassSurface style={styles.formCard}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <FileAudio size={18} color={palette.accent} />
              <Text style={[TYPOGRAPHY.sectionTitle, { color: palette.text }]}>
                Subir MP3 Privado (hasta 25 MB)
              </Text>
            </View>
            <Text style={[TYPOGRAPHY.subhead, { color: palette.textMuted }]}>
              Ideal para preescuchar y amplificar con el Equalizador DSP nativo sin DRM.
            </Text>

            <PressableScale
              onPress={() => void handlePickMp3()}
              style={[
                styles.secondaryBtn,
                { backgroundColor: palette.subtle, alignSelf: "flex-start" },
              ]}
            >
              <Text style={[TYPOGRAPHY.subhead, { color: palette.text }]}>
                {pickedMp3 ? `Seleccionado: ${pickedMp3.name}` : "Elegir archivo .mp3"}
              </Text>
            </PressableScale>

            <TextInput
              value={mp3Title}
              onChangeText={setMp3Title}
              placeholder="Título del track"
              placeholderTextColor={palette.textTertiary}
              style={[
                styles.input,
                {
                  backgroundColor: palette.subtle,
                  color: palette.text,
                  borderColor: palette.cardBorder,
                },
              ]}
            />
            <TextInput
              value={mp3Artist}
              onChangeText={setMp3Artist}
              placeholder="Artista / DJ Set"
              placeholderTextColor={palette.textTertiary}
              style={[
                styles.input,
                {
                  backgroundColor: palette.subtle,
                  color: palette.text,
                  borderColor: palette.cardBorder,
                },
              ]}
            />
            <PressableScale
              disabled={busy || !pickedMp3}
              onPress={() => void handleUploadMp3()}
              style={[styles.fullBtn, { backgroundColor: palette.accent }]}
            >
              <Text style={[TYPOGRAPHY.headline, { color: "#FFFFFF" }]}>
                Subir MP3 al Salón
              </Text>
            </PressableScale>
          </GlassSurface>
        </KeyboardAwareScrollView>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  tabsBar: {
    flexDirection: "row",
    padding: 4,
    borderRadius: 14,
    borderWidth: 1,
    gap: 4,
  },
  tabBtn: {
    flex: 1,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  searchBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    borderRadius: 14,
    borderWidth: 1,
    minHeight: 44,
  },
  searchInput: { flex: 1, fontSize: 15, paddingVertical: 8 },
  trackCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    padding: 12,
    borderRadius: 16,
    borderWidth: 1,
  },
  thumb: { width: 44, height: 44, borderRadius: 10 },
  trackActions: { flexDirection: "row", alignItems: "center", gap: 6 },
  miniBtn: {
    width: 36,
    minHeight: 44,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 6,
  },
  formCard: { gap: 10 },
  input: {
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 11,
    fontSize: 15,
  },
  primaryBtn: {
    paddingHorizontal: 14,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryBtn: {
    paddingHorizontal: 14,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  fullBtn: {
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
    minHeight: 48,
  },
  plCard: { flexDirection: "row", alignItems: "center", gap: 8 },
});
