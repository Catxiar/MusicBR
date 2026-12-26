import { SoundTouchNode } from "@soundtouchjs/audio-worklet";

export async function createSoundTouchProcessor(audio) {
    if (!window.isSecureContext || !window.AudioWorkletNode || !window.AudioContext) {
        throw new Error("Pemrosesan audio lanjutan memerlukan HTTPS atau localhost.");
    }

    const context = new AudioContext();
    const resumePromise = context.resume();
    let source = null;

    try {
        await SoundTouchNode.register(context, "/soundtouch-processor.js");
        const processor = new SoundTouchNode({
            context,
            interpolationStrategy: "lanczos"
        });
        const dryGain = context.createGain();
        const processedGain = context.createGain();
        dryGain.gain.value = 1;
        processedGain.gain.value = 0;
        dryGain.connect(context.destination);
        processor.connect(processedGain);
        processedGain.connect(context.destination);

        source = context.createMediaElementSource(audio);
        source.connect(dryGain);
        source.connect(processor);
        if ("preservesPitch" in audio) audio.preservesPitch = false;
        if ("webkitPreservesPitch" in audio) audio.webkitPreservesPitch = false;
        if ("mozPreservesPitch" in audio) audio.mozPreservesPitch = false;
        await resumePromise;

        function setPlaybackRate(rate) {
            audio.playbackRate = rate;
            processor.playbackRate.setValueAtTime(rate, context.currentTime);
            processor.pitch.setValueAtTime(1, context.currentTime);

            const now = context.currentTime;
            const end = now + 0.06;
            const useProcessing = rate !== 1;
            dryGain.gain.cancelScheduledValues(now);
            processedGain.gain.cancelScheduledValues(now);
            dryGain.gain.setValueAtTime(dryGain.gain.value, now);
            processedGain.gain.setValueAtTime(processedGain.gain.value, now);
            dryGain.gain.linearRampToValueAtTime(useProcessing ? 0 : 1, end);
            processedGain.gain.linearRampToValueAtTime(useProcessing ? 1 : 0, end);
        }

        return {
            resume: () => context.resume(),
            setPlaybackRate
        };
    } catch (error) {
        if (source) {
            await context.resume();
        } else {
            await context.close();
        }
        throw error;
    }
}
