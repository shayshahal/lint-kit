<script lang="ts">
  import { onMount } from 'svelte';
  let { count = 0 }: { count?: number } = $props();
  const doubled = $derived(count * 2);
  onMount(() => {});
</script>
<p>{doubled}</p>
