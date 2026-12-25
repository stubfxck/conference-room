class Pcm extends AudioWorkletProcessor {
  buffer = new Float32Array(1600);
  filled = 0;

  process([input]) {
    const channel = input[0];
    if (channel) {
      for (let i = 0; i < channel.length; i++) {
        this.buffer[this.filled++] = channel[i];
        if (this.filled === this.buffer.length) {
          this.port.postMessage(this.buffer.slice());
          this.filled = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('pcm', Pcm);
