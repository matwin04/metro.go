import { exportGeoJSON } from 'gtfs-to-geojson';

const { outputDirectory, files } = await exportGeoJSON({
    sources: [{ sourceId: 'metro', schedule: { path: './gtfs.zip' } }],
    export: { outputDirectory: './maps', layers: ['stop-coverage'] },
});

console.log(outputDirectory, files); // files includes metro/stop-coverage.geojson