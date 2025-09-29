const axios = require('axios');
const { BlobServiceClient } = require('@azure/storage-blob');

module.exports = async function (context, req) {
  const storageConn = process.env.STORAGE_CONNECTION_STRING;
  const appId = process.env.APPINSIGHTS_APP_ID;
  const appKey = process.env.APPINSIGHTS_API_KEY;
  // const devRingToken = process.env.DEV_RING_TOKEN || '';
  // const argoBaseUrl = process.env.ARGO_BASE_URL || 'https://argo.hexagonppm.com/graphicsamples/2dsamples/Production/';
  const filesContainerName = 'argofiles';
  const resultsContainerName = 'onrunduty-results';
  // const numAttempts = 3;

  if (!storageConn || !appId || !appKey) {
    context.log('Missing required configuration (STORAGE_CONNECTION_STRING / APPINSIGHTS_APP_ID / APPINSIGHTS_API_KEY).');
    context.res = { status: 500, body: 'Missing configuration.' };
    return;
  }

  const kql = `
requests
| where operation_Name has "GET"
| where operation_Name contains "Graphics"
| parse kind=regex url with * "(.+(!3A!2F!2F))+" Customer:string '(\\.(intergraphsmartcloud\\.com|prod\\.smartplantcloud\\.net|hexagonppm\\.com).+(!2F))+' Filename:string @"(',|'\))"
| parse kind=regex url with * "(drawingUrl='|Drawings\\(')" FileURL:string "(',|'\\))"
| extend DecodedFileURL=replace_strings(FileURL, dynamic(['!3A', '!2F']), dynamic([':', '/']))
| summarize Number_of_Calls = count(), allResultCodes = array_sort_asc(make_set(resultCode, 10)), LastTimeCalled = arg_max(timestamp, DecodedFileURL) by Filename, Customer
| where allResultCodes has_any("500", "501", "502", "503", "504")
  `.replace(/\n\s+/g, ' ');

  let aiResponse;
  try {
    aiResponse = await axios.post(
      `https://api.applicationinsights.io/v1/apps/${appId}/query`,
      { query: kql, timespan: 'PT1H' },
      { headers: { 'x-api-key': appKey } }
    );
  } catch (err) {
    context.log.error('App Insights query failed:', err.message);
    context.res = { status: 500, body: 'Failed to query Application Insights: ' + err.message };
    return;
  }

  const failingRequests = [];
  const tables = aiResponse.data && aiResponse.data.tables;
  if (tables && tables.length > 0) {
    const cols = tables[0].columns.map(c => c.name);
    const rows = tables[0].rows || [];
    for (const row of rows) {
      const obj = {};
      for (let i = 0; i < cols.length; i++) {
        obj[cols[i]] = row[i];
      }
      failingRequests.push(obj);
    }
  }

  context.log(`Found ${failingRequests.length} failing requests.`);

  const blobService = BlobServiceClient.fromConnectionString(storageConn);
  const filesContainer = blobService.getContainerClient(filesContainerName);
  const resultsContainer = blobService.getContainerClient(resultsContainerName);
  await filesContainer.createIfNotExists();
  await resultsContainer.createIfNotExists();

  const runResults = [];

  for (const fr of failingRequests) {
    const fileName = fr.Filename || fr.FileName || fr.filename;
    const decodedUrl = fr.DecodedFileURL || fr.FileURL || fr.decodedFileURL;
    const entry = { fileName, decodedUrl, numberOfCalls: fr.Number_of_Calls || null, allResultCodes: fr.allResultCodes || null };

    context.log(`Processing ${fileName}`);

    try {
      const downloadResp = await axios.get(decodedUrl, { responseType: 'arraybuffer', timeout: 120000, validateStatus: () => true });
      if (downloadResp.status !== 200) {
        entry.upload = { success: false, error: 'Download failed with status ' + downloadResp.status };
        runResults.push(entry);
        continue;
      }
      const buffer = Buffer.from(downloadResp.data);

      const blobPath = `graphicsamples/2dsamples/Production/${fileName}`;
      const blockBlobClient = filesContainer.getBlockBlobClient(blobPath);
      await blockBlobClient.uploadData(buffer);
      entry.upload = { success: true, blobPath };

      // ================================
      // Skipping Dev Ring Testing for now
      // ================================
      // entry.devRing = { attempts: [] };
      // if (devRingToken && devRingToken.length > 0) {
      //   ...
      // } else {
      //   entry.devRing = { skipped: true };
      // }

    } catch (err) {
      context.log.error('Error processing file:', fileName, err.message);
      entry.upload = { success: false, error: err.message };
    }

    runResults.push(entry);
  }

  const timestamp = new Date().toISOString().replace(/:/g, '-');
  const resultBlobName = `onrunduty-${timestamp}.json`;
  const resultBlobClient = resultsContainer.getBlockBlobClient(resultBlobName);
  await resultBlobClient.uploadData(Buffer.from(JSON.stringify(runResults, null, 2)));

  context.log('Results saved to', resultBlobName);

  context.res = {
    status: 200,
    body: { summary: { filesProcessed: runResults.length, resultBlob: resultBlobName }, results: runResults }
  };
};
