// ============================================================
// VOICE AI BACKEND — Dental Clinic AI
// ============================================================

require('dotenv').config();
const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const { Pool } = require('pg');
const axios = require('axios');
const twilio = require('twilio');
const Groq = require('groq-sdk');

const app = express();
app.use(cors());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json());

// ============================================================
// DATABASE CONNECTION
// ============================================================
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

// Test database connection on startup
pool.connect((err, client, release) => {
  if (err) {
    console.error('❌ DATABASE CONNECTION FAILED:', err.message);
    console.error('Full error:', err);
  } else {
    console.log('✅ Database connected successfully');
    release();
  }
});

// Catch any unhandled errors
process.on('uncaughtException', (err) => {
  console.error('❌ UNCAUGHT EXCEPTION:', err.message);
  console.error(err.stack);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('❌ UNHANDLED REJECTION:', reason);
});

// ============================================================
// API CLIENTS
// ============================================================
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
const twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);

// ============================================================
// HEALTH CHECK
// ============================================================
app.get('/', (req, res) => {
  res.json({ status: 'ok', message: 'Voice AI Server is running' });
});

app.get('/health', async (req, res) => {
  try {
    const result = await pool.query('SELECT NOW()');
    res.json({ status: 'healthy', db_time: result.rows[0].now });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ============================================================
// TWILIO WEBHOOK — INCOMING CALL
// ============================================================
app.post('/voice/incoming', async (req, res) => {
  console.log('📞 Incoming call from:', req.body.From);
  const { From, To, CallSid } = req.body;
  
  try {
    // Get first tenant (the test clinic)
    const tenantResult = await pool.query('SELECT * FROM tenants LIMIT 1');
    const tenant = tenantResult.rows[0];
    
    // Log the call
    await pool.query(
      `INSERT INTO call_logs (tenant_id, phone_number, direction, status, twilio_call_sid)
       VALUES ($1, $2, $3, $4, $5)`,
      [tenant.id, From, 'inbound', 'in-progress', CallSid]
    );
    
    // Respond with TwiML greeting + start gathering speech
    const twiml = new twilio.twiml.VoiceResponse();
    
    const gather = twiml.gather({
      input: 'speech',
      action: '/voice/process',
      method: 'POST',
      speechTimeout: 'auto',
      language: 'en-US'
    });
    
    gather.say({
      voice: 'Polly.Joanna-Neural'
    }, 'Hello! Thank you for calling Al Shifa Dental Clinic. This is Zara. How can I help you today?');
    
    // If no input received, say goodbye
    twiml.say({ voice: 'Polly.Joanna-Neural' }, 'I didn\'t hear anything. Please call back. Goodbye!');
    
    res.type('text/xml');
    res.send(twiml.toString());
  } catch (err) {
    console.error('Error in /voice/incoming:', err);
    const twiml = new twilio.twiml.VoiceResponse();
    twiml.say('Sorry, we are experiencing technical difficulties. Please call back later.');
    res.type('text/xml');
    res.send(twiml.toString());
  }
});

// ============================================================
// TWILIO WEBHOOK — PROCESS CUSTOMER SPEECH
// ============================================================
app.post('/voice/process', async (req, res) => {
  const { SpeechResult, From, CallSid } = req.body;
  console.log('🎙️ Customer said:', SpeechResult);
  
  try {
    // Get tenant + their system prompt
    const tenantResult = await pool.query('SELECT * FROM tenants LIMIT 1');
    const tenant = tenantResult.rows[0];
    
    // Get call log
    const callResult = await pool.query(
      'SELECT * FROM call_logs WHERE twilio_call_sid = $1',
      [CallSid]
    );
    const call = callResult.rows[0];
    
    // Get conversation history for this call
    const historyResult = await pool.query(
      `SELECT speaker, text FROM transcript_turns 
       WHERE call_log_id = $1 
       ORDER BY turn_number ASC`,
      [call.id]
    );
    
    const messages = [
      { role: 'system', content: tenant.system_prompt },
      ...historyResult.rows.map(row => ({
        role: row.speaker === 'ai' ? 'assistant' : 'user',
        content: row.text
      })),
      { role: 'user', content: SpeechResult }
    ];
    
    // Get AI response from Groq
    const completion = await groq.chat.completions.create({
      messages: messages,
      model: 'llama-3.3-70b-versatile',
      max_tokens: 100,
      temperature: 0.7
    });
    
    const aiResponse = completion.choices[0].message.content;
    console.log('🤖 Zara replies:', aiResponse);
    
    // Save customer's turn
    const turnNumber = historyResult.rows.length + 1;
    await pool.query(
      `INSERT INTO transcript_turns (call_log_id, turn_number, speaker, text)
       VALUES ($1, $2, $3, $4)`,
      [call.id, turnNumber, 'customer', SpeechResult]
    );
    
    // Save AI's turn
    await pool.query(
      `INSERT INTO transcript_turns (call_log_id, turn_number, speaker, text)
       VALUES ($1, $2, $3, $4)`,
      [call.id, turnNumber + 1, 'ai', aiResponse]
    );
    
    // Detect if customer wants to hang up
    const wantsToEnd = /bye|goodbye|thank you|that's all|nothing else/i.test(SpeechResult);
    
    const twiml = new twilio.twiml.VoiceResponse();
    
    if (wantsToEnd) {
      twiml.say({ voice: 'Polly.Joanna-Neural' }, aiResponse);
      twiml.say({ voice: 'Polly.Joanna-Neural' }, 'Thank you for calling Al Shifa Dental Clinic. Have a wonderful day!');
      twiml.hangup();
      
      // Mark call as completed
      await pool.query(
        `UPDATE call_logs SET status = 'completed', updated_at = NOW() WHERE id = $1`,
        [call.id]
      );
      
      // Auto-analyze the call in the background (don't wait for it)
      setTimeout(() => {
        analyzeCall(call.id).then(result => {
          if (result) console.log('🧠 Auto-analysis complete for call', call.id);
        });
      }, 2000);
    } else {
      const gather = twiml.gather({
        input: 'speech',
        action: '/voice/process',
        method: 'POST',
        speechTimeout: 'auto',
        language: 'en-US'
      });
      
      gather.say({ voice: 'Polly.Joanna-Neural' }, aiResponse);
      
      // Fallback if customer doesn't respond
      twiml.say({ voice: 'Polly.Joanna-Neural' }, 'Are you still there? Goodbye!');
      twiml.hangup();
    }
    
    res.type('text/xml');
    res.send(twiml.toString());
  } catch (err) {
    console.error('Error in /voice/process:', err);
    const twiml = new twilio.twiml.VoiceResponse();
    twiml.say('I apologize for the inconvenience. Goodbye.');
    twiml.hangup();
    res.type('text/xml');
    res.send(twiml.toString());
  }
});

// ============================================================
// LEARNING ENGINE — Analyze calls + improve prompts
// ============================================================

// Function to analyze a single call using AI
async function analyzeCall(callId) {
  try {
    // Get the call and all transcript turns
    const callResult = await pool.query('SELECT * FROM call_logs WHERE id = $1', [callId]);
    if (callResult.rows.length === 0) return null;
    const call = callResult.rows[0];
    
    const turnsResult = await pool.query(
      'SELECT speaker, text FROM transcript_turns WHERE call_log_id = $1 ORDER BY turn_number',
      [callId]
    );
    
    if (turnsResult.rows.length === 0) return null;
    
    // Build conversation string
    const conversation = turnsResult.rows.map(t => 
      `${t.speaker.toUpperCase()}: ${t.text}`
    ).join('\n');
    
    // Ask Groq to analyze the call
    const analysisPrompt = `You are analyzing a phone call between an AI dental receptionist (Zara) and a customer. Based on this conversation, return ONLY a JSON object with these fields:

{
  "outcome": "appointment_booked" | "question_answered" | "callback_requested" | "customer_left_unsatisfied" | "unclear",
  "sentiment": "positive" | "neutral" | "negative",
  "quality_score": (1-10 number, 10=excellent),
  "customer_concern": "brief description of what they wanted",
  "issues_found": ["list specific things AI did wrong, if any"],
  "what_worked": ["list specific things AI did well"]
}

CONVERSATION:
${conversation}

Return ONLY the JSON, no other text.`;

    const completion = await groq.chat.completions.create({
      messages: [{ role: 'user', content: analysisPrompt }],
      model: 'llama-3.3-70b-versatile',
      temperature: 0.3,
      max_tokens: 500
    });
    
    let analysis;
    try {
      const responseText = completion.choices[0].message.content;
      // Extract JSON from response (in case AI adds extra text)
      const jsonMatch = responseText.match(/\{[\s\S]*\}/);
      analysis = JSON.parse(jsonMatch ? jsonMatch[0] : responseText);
    } catch (e) {
      console.error('Failed to parse AI analysis:', e);
      return null;
    }
    
    // Update call_logs with analysis
    await pool.query(
      `UPDATE call_logs 
       SET outcome = $1, sentiment = $2, call_quality_score = $3, 
           customer_concern = $4, transcript = $5, updated_at = NOW()
       WHERE id = $6`,
      [
        analysis.outcome,
        analysis.sentiment,
        analysis.quality_score,
        analysis.customer_concern,
        conversation,
        callId
      ]
    );
    
    console.log(`📊 Analyzed call ${callId}: ${analysis.outcome} (quality: ${analysis.quality_score}/10)`);
    return analysis;
    
  } catch (err) {
    console.error('Error analyzing call:', err);
    return null;
  }
}

// API: Manually trigger analysis of all unanalyzed calls
app.post('/api/learning/analyze-all', async (req, res) => {
  try {
    // Get all calls without a quality score
    const unanalyzed = await pool.query(
      `SELECT id FROM call_logs WHERE call_quality_score IS NULL AND status = 'completed'`
    );
    
    console.log(`🧠 Starting analysis of ${unanalyzed.rows.length} calls...`);
    
    const results = [];
    for (const row of unanalyzed.rows) {
      const analysis = await analyzeCall(row.id);
      if (analysis) results.push({ call_id: row.id, ...analysis });
      // Small delay to avoid rate limits
      await new Promise(r => setTimeout(r, 1000));
    }
    
    res.json({ 
      success: true, 
      analyzed_count: results.length,
      results 
    });
  } catch (err) {
    console.error('Bulk analysis error:', err);
    res.status(500).json({ error: err.message });
  }
});

// API: Get learning insights (what's working, what's not)
app.get('/api/learning/insights', async (req, res) => {
  try {
    // Get aggregate stats
    const stats = await pool.query(`
      SELECT 
        COUNT(*) as total_calls,
        COUNT(*) FILTER (WHERE outcome = 'appointment_booked') as appointments,
        AVG(call_quality_score) as avg_quality,
        AVG(CASE 
          WHEN sentiment = 'positive' THEN 1 
          WHEN sentiment = 'neutral' THEN 0 
          ELSE -1 END) as sentiment_score
      FROM call_logs 
      WHERE created_at > NOW() - INTERVAL '30 days'
    `);
    
    // Get worst-performing calls (for learning)
    const worstCalls = await pool.query(`
      SELECT id, customer_concern, call_quality_score, outcome, created_at
      FROM call_logs 
      WHERE call_quality_score IS NOT NULL 
      ORDER BY call_quality_score ASC 
      LIMIT 5
    `);
    
    // Get best-performing calls (to learn from successes)
    const bestCalls = await pool.query(`
      SELECT id, customer_concern, call_quality_score, outcome, created_at
      FROM call_logs 
      WHERE call_quality_score IS NOT NULL 
      ORDER BY call_quality_score DESC 
      LIMIT 5
    `);
    
    res.json({
      stats: stats.rows[0],
      worst_calls: worstCalls.rows,
      best_calls: bestCalls.rows
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API: Generate improved system prompt based on failed calls
app.post('/api/learning/improve-prompt', async (req, res) => {
  try {
    // Get current active prompt
    const tenantResult = await pool.query('SELECT * FROM tenants LIMIT 1');
    const tenant = tenantResult.rows[0];
    const currentPrompt = tenant.system_prompt;
    
    // Get worst 10 calls and their transcripts
    const worstCalls = await pool.query(`
      SELECT cl.id, cl.customer_concern, cl.outcome, cl.call_quality_score, cl.transcript
      FROM call_logs cl
      WHERE cl.call_quality_score IS NOT NULL AND cl.call_quality_score < 6
      ORDER BY cl.call_quality_score ASC 
      LIMIT 10
    `);
    
    if (worstCalls.rows.length < 3) {
      return res.json({ 
        success: false, 
        message: 'Need at least 3 low-quality calls to improve. Currently have ' + worstCalls.rows.length 
      });
    }
    
    // Build the improvement prompt
    const failedConversations = worstCalls.rows.map((c, i) => 
      `--- FAILED CALL ${i+1} (Quality: ${c.call_quality_score}/10, Outcome: ${c.outcome}) ---\nCustomer wanted: ${c.customer_concern}\nConversation:\n${c.transcript || 'N/A'}\n`
    ).join('\n');
    
    const improvementPrompt = `You are an AI prompt engineer. Your job is to improve the system prompt of a dental clinic AI receptionist named Zara.

CURRENT SYSTEM PROMPT:
${currentPrompt}

PROBLEMS: Below are ${worstCalls.rows.length} calls that scored poorly. Analyze them and create an IMPROVED system prompt that fixes these issues.

${failedConversations}

Return ONLY the new improved system prompt (no explanation, no preamble). It should:
1. Keep Zara's warm professional tone
2. Add specific instructions to fix the issues seen in failed calls
3. Stay under 500 words
4. Be in plain text (no markdown, no special characters)`;

    const completion = await groq.chat.completions.create({
      messages: [{ role: 'user', content: improvementPrompt }],
      model: 'llama-3.3-70b-versatile',
      temperature: 0.7,
      max_tokens: 800
    });
    
    const newPrompt = completion.choices[0].message.content.trim();
    
    // Save as new version (don't activate yet — let admin review)
    const versionResult = await pool.query(
      `SELECT COALESCE(MAX(version), 0) + 1 as next_version FROM prompt_versions WHERE tenant_id = $1`,
      [tenant.id]
    );
    const nextVersion = versionResult.rows[0].next_version;
    
    await pool.query(
      `INSERT INTO prompt_versions (tenant_id, prompt_text, version, active)
       VALUES ($1, $2, $3, FALSE)`,
      [tenant.id, newPrompt, nextVersion]
    );
    
    res.json({
      success: true,
      current_prompt: currentPrompt,
      improved_prompt: newPrompt,
      new_version: nextVersion,
      based_on_failed_calls: worstCalls.rows.length,
      message: 'New prompt saved as version ' + nextVersion + '. Use /api/learning/activate-prompt/' + nextVersion + ' to activate it.'
    });
  } catch (err) {
    console.error('Prompt improvement error:', err);
    res.status(500).json({ error: err.message });
  }
});

// API: Activate a specific prompt version
app.post('/api/learning/activate-prompt/:version', async (req, res) => {
  try {
    const { version } = req.params;
    const tenantResult = await pool.query('SELECT id FROM tenants LIMIT 1');
    const tenant = tenantResult.rows[0];
    
    // Get the prompt to activate
    const promptResult = await pool.query(
      'SELECT * FROM prompt_versions WHERE tenant_id = $1 AND version = $2',
      [tenant.id, version]
    );
    
    if (promptResult.rows.length === 0) {
      return res.status(404).json({ error: 'Version not found' });
    }
    
    // Deactivate all other versions
    await pool.query('UPDATE prompt_versions SET active = FALSE WHERE tenant_id = $1', [tenant.id]);
    
    // Activate this version
    await pool.query(
      'UPDATE prompt_versions SET active = TRUE WHERE tenant_id = $1 AND version = $2',
      [tenant.id, version]
    );
    
    // Update tenant's main system_prompt
    await pool.query(
      'UPDATE tenants SET system_prompt = $1, updated_at = NOW() WHERE id = $2',
      [promptResult.rows[0].prompt_text, tenant.id]
    );
    
    res.json({ 
      success: true, 
      message: `Prompt version ${version} is now active`,
      prompt: promptResult.rows[0].prompt_text 
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API: List all prompt versions
app.get('/api/learning/prompts', async (req, res) => {
  try {
    const tenantResult = await pool.query('SELECT id FROM tenants LIMIT 1');
    const tenant = tenantResult.rows[0];
    
    const prompts = await pool.query(
      `SELECT version, active, created_at, LEFT(prompt_text, 200) as preview
       FROM prompt_versions WHERE tenant_id = $1 ORDER BY version DESC`,
      [tenant.id]
    );
    
    res.json({ prompts: prompts.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Auto-analyze calls when they complete (modify your /voice/process route)
// We'll add this in the next step

// ============================================================
// API: GET ALL CALL LOGS (for dashboard)
// ============================================================
app.get('/api/calls', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM call_logs ORDER BY created_at DESC LIMIT 100`
    );
    res.json({ calls: result.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// START SERVER
// ============================================================
const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`🎙️ Voice AI Server running on port ${PORT}`);
  console.log(`🌐 Server is listening on 0.0.0.0:${PORT}`);
});