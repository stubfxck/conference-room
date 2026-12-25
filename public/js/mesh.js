
export class Mesh {
  constructor({ selfId, ice, hide, send, local, onChange }) {
    Object.assign(this, { selfId, ice, hide, send, local, onChange });
    this.peers = new Map();
  }

  add(id, initiator) {
    const pc = new RTCPeerConnection({
      iceServers: this.ice, bundlePolicy: 'max-bundle', iceTransportPolicy: this.hide ? 'relay' : 'all',
    });
    const peer = {
      id, pc, streams: new Map(), main: null, screen: [],
      polite: this.selfId < id, making: false, ignore: false,
    };
    this.peers.set(id, peer);

    pc.onnegotiationneeded = async () => {
      try {
        peer.making = true;
        await pc.setLocalDescription();
        this.send({ type: 'sdp', description: pc.localDescription }, id);
      } catch (err) { console.error(err); } finally { peer.making = false; }
    };
    pc.onicecandidate = ({ candidate }) => { if (candidate) this.send({ type: 'ice', candidate }, id); };
    pc.ontrack = ({ streams, track }) => {
      const stream = streams[0] || (peer.fallback ||= new MediaStream());
      if (!streams[0]) stream.addTrack(track);
      peer.streams.set(stream.id, stream);
      stream.onremovetrack = () => {
        if (!stream.getTracks().length) peer.streams.delete(stream.id);
        this.onChange();
      };
      track.onunmute = () => this.onChange();
      this.onChange();
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') pc.restartIce();
      if (pc.connectionState === 'connected') this.tune();
      this.onChange();
    };

    if (initiator) {
      const { stream } = this.local;
      const slot = (kind) => pc.addTransceiver(kind, { direction: 'sendrecv', streams: [stream] });
      peer.main = { audio: slot('audio'), video: slot('video') };
      this.syncPeer(peer);
    }
    return peer;
  }

  adopt(peer) {
    peer.main = {};
    for (const tx of peer.pc.getTransceivers()) {
      const { kind } = tx.receiver.track;
      if (peer.main[kind]) continue;
      tx.direction = 'sendrecv';
      tx.sender.setStreams?.(this.local.stream);
      peer.main[kind] = tx;
    }
  }

  syncPeer(peer) {
    if (!peer.main) return;
    const { stream, screen } = this.local;
    for (const [kind, { sender }] of Object.entries(peer.main)) {
      const track = stream.getTracks().find((t) => t.kind === kind) || null;
      if (sender.track !== track) sender.replaceTrack(track).then(() => this.tune(), () => {});
    }
    const wanted = screen ? screen.getTracks() : [];
    peer.screen = peer.screen.filter(({ tx, track }) => {
      if (wanted.includes(track)) return true;
      tx.stop();
      return false;
    });
    for (const track of wanted) {
      if (peer.screen.some((s) => s.track === track)) continue;
      peer.screen.push({ track, tx: peer.pc.addTransceiver(track, { direction: 'sendonly', streams: [screen] }) });
    }
  }

  sync() {
    for (const peer of this.peers.values()) this.syncPeer(peer);
    this.tune();
  }

  tune() {
    const n = Math.max(1, this.peers.size);
    for (const peer of this.peers.values()) {
      const apply = (sender, limits, preference) => {
        if (!sender?.track) return;
        const params = sender.getParameters();
        if (!params.encodings?.length) return;
        Object.assign(params.encodings[0], limits);
        if (preference) params.degradationPreference = preference;
        sender.setParameters(params).catch(() => {});
      };
      apply(peer.main?.audio.sender, { maxBitrate: 32_000 });
      const camera = { 720: 2_000_000, 1080: 3_500_000 }[this.local.view.camHeight] || 900_000;
      apply(peer.main?.video.sender, {
        maxBitrate: Math.min(camera, Math.round(camera * 2.7 / n)),
        scaleResolutionDownBy: n > 4 ? 2 : 1,
      });
      for (const { track, tx } of peer.screen) {
        if (track.kind !== 'video') continue;
        const { height, fps, mode } = this.local.cast;
        const pixels = { 720: 1, 1080: 2, 1440: 3.2 }[height] || 4;
        const wanted = Math.round(1_200_000 * pixels * Math.sqrt(fps / 15));
        apply(tx.sender, { maxBitrate: Math.min(wanted, Math.round(16_000_000 / n)), maxFramerate: fps },
          mode === 'motion' ? 'maintain-framerate' : 'maintain-resolution');
      }
    }
  }

  async signal(id, msg) {
    const peer = this.peers.get(id);
    if (!peer) return;
    const { pc } = peer;
    try {
      if (msg.type === 'sdp') {
        const collision = msg.description.type === 'offer' && (peer.making || pc.signalingState !== 'stable');
        peer.ignore = !peer.polite && collision;
        if (peer.ignore) return;
        await pc.setRemoteDescription(msg.description);
        if (msg.description.type === 'answer') this.tune();
        if (msg.description.type === 'offer') {
          if (!peer.main) { this.adopt(peer); this.syncPeer(peer); }
          await pc.setLocalDescription();
          this.send({ type: 'sdp', description: pc.localDescription }, id);
        }
      } else {
        await pc.addIceCandidate(msg.candidate).catch((err) => { if (!peer.ignore) throw err; });
      }
    } catch (err) { console.error(err); }
  }

  remove(id) {
    this.peers.get(id)?.pc.close();
    this.peers.delete(id);
    this.tune();
  }

  close() {
    for (const id of [...this.peers.keys()]) this.remove(id);
  }
}
