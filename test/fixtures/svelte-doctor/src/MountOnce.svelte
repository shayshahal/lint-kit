<script lang="ts">
  import { onMount } from 'svelte';
  let { onready }: { onready: (node: HTMLElement) => () => void } = $props();
  let el: HTMLElement;
  onMount(() => onready(el));
</script>
<p bind:this={el}>ready</p>
